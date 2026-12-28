import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect as netConnect } from "node:net";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const launcher = fileURLToPath(new URL("../scripts/connect.mjs", import.meta.url));

function rawUpgrade(port, path, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1");
    let response = "";
    const headers = {
      Host: `127.0.0.1:${port}`,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version": "13",
      ...extraHeaders,
    };
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      response += chunk.toString("latin1");
      if (response.includes("\r\n\r\n")) {
        const statusLine = response.split("\r\n")[0] ?? "";
        const match = statusLine.match(/^HTTP\/\d\.\d (\d{3})/);
        socket.destroy();
        resolve({ status: match ? Number(match[1]) : 0, raw: response });
      }
    });
    socket.on("end", () => {
      const statusLine = response.split("\r\n")[0] ?? "";
      const match = statusLine.match(/^HTTP\/\d\.\d (\d{3})/);
      resolve({ status: match ? Number(match[1]) : 0, raw: response });
    });
    const req = [`GET ${path} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n");
    socket.write(req);
  });
}

test("two private preview hubs keep credentials separate and remain selectable when one is offline", { timeout: 65000 }, async (t) => {
  const remote = new URL("https://native-preview.example");
  const directory = await mkdtemp(join(tmpdir(), "preview-hubs-"));
  const requests = [];
  const upgrades = [];
  const servers = [];
  const targets = [];
  let child;
  // One cleanup hook: a t.after hook that throws skips the hooks after it, so
  // separate hooks could leave the preview or the hubs running and hang the
  // test file. Stop the preview first: it holds connections to the hubs and
  // keeps writing to the state folder. Then close the hubs, then remove the
  // folder, retrying because Vite's esbuild helper can finish a cache write
  // just after the preview exits.
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      // A failed assertion may leave a proxy connection open. Teardown must still
      // finish so the test runner can report the original failure instead of hanging.
      const forceStop = setTimeout(() => child.kill("SIGKILL"), 2000);
      try {
        await exited;
      } finally {
        clearTimeout(forceStop);
      }
    }
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const id of ["one", "two"]) {
    const token = `synthetic-${id}-key`;
    const tokenFile = join(directory, `${id}.key`);
    await writeFile(tokenFile, token, { mode: 0o600 });
    const server = createServer(async (req, res) => {
      requests.push({
        id,
        path: req.url,
        auth: req.headers.authorization,
        origin: req.headers.origin,
        cookie: req.headers.cookie,
        key: req.headers["idempotency-key"],
      });
      if (req.url.includes("ticket=")) {
        assert.equal(req.headers.authorization, undefined);
        assert.equal(req.headers.origin, undefined);
        assert.equal(req.headers.cookie, undefined);
      } else {
        assert.equal(req.headers.authorization, `Bearer ${token}`);
      }
      res.setHeader("Content-Type", "application/json");
      if (req.url.includes("events/stream")) {
        res.setHeader("Content-Type", "text/event-stream");
        return res.end('data: {"cursor":"1"}\n\n');
      }
      if (req.headers.range) {
        res.statusCode = 206;
        res.setHeader("Content-Range", "bytes 0-3/4");
        return res.end("data");
      }
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        return res.end(JSON.stringify({ id, body: JSON.parse(body) }));
      }
      res.end(JSON.stringify({ serverId: id, version: { backend: "native" } }));
    });
    server.on("upgrade", (req, socket) => {
      upgrades.push({
        id,
        url: req.url,
        auth: req.headers.authorization,
        origin: req.headers.origin,
        cookie: req.headers.cookie,
      });
      socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    targets.push({ id, name: `Hub ${id}`, server: `http://127.0.0.1:${server.address().port}`, endpoint: `https://${id}.example`, tokenFile });
  }
  const config = join(directory, "connections.json");
  await writeFile(config, JSON.stringify(targets), { mode: 0o600 });
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  child = spawn(process.execPath, [launcher, "--connections-file", config, "--state-dir", directory], {
    env: { PATH: process.env.PATH, HOME: directory, CLIENT_UI_PORT: String(port), CLIENT_UI_ORIGIN: remote.origin },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "",
    diagnostics = "";
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk;
  });
  const ready = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error(`Preview startup failed: ${diagnostics.slice(-1000)}`)), 55000);
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(Error(`Preview exited: ${diagnostics.slice(-1000)}`));
    });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/https:\/\/native-preview\.example\/#dev=([a-f0-9]{64})/);
      if (match) {
        clearTimeout(timeout);
        resolve({ origin: `http://127.0.0.1:${port}`, key: match[1] });
      }
    });
  });
  // Model an HTTPS proxy forwarding its Host header to the loopback listener.
  const fetchPreview = async (url, options) => {
    const response = await new Promise((resolve, reject) => {
      const req = request(url, { method: options?.method, headers: { ...options?.headers, Host: remote.host } }, resolve);
      req.once("error", reject);
      req.end(options?.body);
    });
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    return new Response(options?.method === "HEAD" ? null : Buffer.concat(chunks), { status: response.statusCode, headers: response.headers });
  };
  const upgrade = (path, headers) => rawUpgrade(port, path, { Host: remote.host, ...headers });
  const headers = { Authorization: `Bearer ${ready.key}` };
  assert.equal((await fetch(ready.origin)).status, 403);
  const html = await (await fetchPreview(ready.origin)).text();
  const script = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(script, "preview uses the built UI");
  assert.equal((await fetchPreview(ready.origin + script)).status, 200);
  for (const name of ["src/main.tsx", "ui-connect-secret", "connections.json", "one.key", "two.key"]) {
    for (const auth of [undefined, headers]) {
      assert.equal((await fetchPreview(`${ready.origin}/${name}`, { headers: auth })).status, 404);
    }
  }
  assert.equal((await fetchPreview(ready.origin, { headers: { Origin: "https://untrusted.example" } })).status, 403);
  assert.equal((await fetchPreview(`${ready.origin}/__dev/connections`)).status, 403);
  const hubs = await (await fetchPreview(`${ready.origin}/__dev/connections`, { headers })).json();
  assert.deepEqual(
    hubs,
    targets.map(({ id, name, endpoint }) => ({ id, name, endpoint })),
  );
  assert.ok(!JSON.stringify(hubs).includes("token"));
  for (const id of ["one", "two"]) {
    const session = await fetchPreview(`${ready.origin}/__dev/session?hub=${id}`, { headers });
    assert.match(session.headers.get("set-cookie"), /; Secure/);
    const data = await session.json();
    assert.equal(data.endpoint, `https://${id}.example`);
    assert.equal(data.proxyPath, `/__hubs/${id}`);
    const prefix = `${ready.origin}${data.proxyPath}`;
    assert.equal((await (await fetchPreview(`${prefix}/v1/status`, { headers })).json()).serverId, id);
    const sent = await (
      await fetchPreview(`${prefix}/v1/accounts/a/sends`, {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "stable-key" },
        body: '{"text":"fixture"}',
      })
    ).json();
    assert.deepEqual(sent, { id, body: { text: "fixture" } });
    assert.equal((await fetchPreview(`${prefix}/v1/accounts/a/events/stream`, { headers })).headers.get("content-type"), "text/event-stream");
    assert.equal((await fetchPreview(`${prefix}/v1/accounts/a/media/m/content`, { headers: { ...headers, Range: "bytes=0-3" } })).status, 206);
    const before = requests.length;
    for (const [path, options] of [
      ["/v1/tokens", { headers }],
      ["/v1/daemon/shutdown", { method: "POST", headers }],
      ["/v1/status", { headers: { ...headers, Origin: "https://untrusted.example" } }],
      ["/v1/status", {}],
    ]) {
      assert.ok([401, 403].includes((await fetchPreview(prefix + path, options)).status));
    }
    assert.equal(requests.length, before);
  }
  assert.equal((await fetchPreview(`${ready.origin}/__hubs/unknown/v1/status`, { headers })).status, 404);
  assert.ok(requests.filter((item) => item.key).every((item) => item.key === "stable-key"));

  // WebSocket upgrades allow only ticket-authenticated calls sockets from the preview origin.
  const ticket = "a".repeat(64);
  const okControl = await upgrade(`/__hubs/one/v1/accounts/a/calls/socket?ticket=${ticket}`, {
    Origin: remote.origin,
    Cookie: "agentwechat-connect=secret-cookie",
  });
  assert.equal(okControl.status, 101);
  const okMedia = await upgrade(`/__hubs/two/v1/accounts/a/calls/call-1/media?ticket=${ticket}`, {
    Origin: remote.origin,
  });
  assert.equal(okMedia.status, 101);
  assert.equal(upgrades.length, 2);
  assert.equal(upgrades[0].id, "one");
  assert.equal(upgrades[0].url, `/v1/accounts/a/calls/socket?ticket=${ticket}`);
  assert.equal(upgrades[0].auth, undefined);
  assert.equal(upgrades[0].origin, undefined);
  assert.equal(upgrades[0].cookie, undefined);
  assert.equal(upgrades[1].id, "two");
  assert.equal(upgrades[1].url, `/v1/accounts/a/calls/call-1/media?ticket=${ticket}`);

  const beforeBlocked = upgrades.length;
  for (const [badPath, badHeaders, expectedStatus] of [
    [`/__hubs/one/v1/accounts/a/calls/socket`, { Origin: remote.origin }, 403],
    [`/__hubs/one/v1/accounts/a/calls/socket?ticket=short`, { Origin: remote.origin }, 403],
    [`/__hubs/one/v1/accounts/a/calls/socket?ticket=${ticket}`, {}, 403],
    [`/__hubs/one/v1/accounts/a/calls/socket?ticket=${ticket}`, { Origin: "" }, 403],
    [`/__hubs/one/v1/accounts/a/calls/socket?ticket=${ticket}`, { Origin: "https://untrusted.example" }, 403],
    [`/__hubs/one/v1/accounts/../a/calls/socket?ticket=${ticket}`, { Origin: remote.origin }, 403],
    [`/__hubs/one/v1/accounts//calls/socket?ticket=${ticket}`, { Origin: remote.origin }, 403],
    [`/__hubs/one/v1/status?ticket=${ticket}`, { Origin: remote.origin }, 403],
    [`/__hubs/unknown/v1/accounts/a/calls/socket?ticket=${ticket}`, { Origin: remote.origin }, 404],
  ]) {
    const res = await upgrade(badPath, badHeaders);
    assert.equal(res.status, expectedStatus, `expected ${expectedStatus} for ${badPath}`);
  }
  assert.equal(upgrades.length, beforeBlocked);

  // Ticket-authenticated media and Moments content GET/HEAD requests pass through without Authorization, stripping cookies/origin.
  const mediaTicket = "b".repeat(64);
  const ticketMedia = await fetchPreview(`${ready.origin}/__hubs/one/v1/accounts/a/media/asset_1/content?ticket=${mediaTicket}`, {
    headers: { Range: "bytes=0-3", Cookie: "agentwechat-connect=secret-cookie", Origin: remote.origin },
  });
  assert.equal(ticketMedia.status, 206);
  const ticketMoment = await fetchPreview(`${ready.origin}/__hubs/two/v1/accounts/a/moments/12345/media/0/content?ticket=${mediaTicket}&download=1`, {
    method: "HEAD",
    headers: { Cookie: "agentwechat-connect=secret-cookie" },
  });
  assert.equal(ticketMoment.status, 200);
  const ticketFavChannels = await fetchPreview(`${ready.origin}/__hubs/two/v1/accounts/a/favorites/16/channels/content?variant=full&ticket=${mediaTicket}`, {
    headers: { Range: "bytes=0-3", Cookie: "agentwechat-connect=secret-cookie", Origin: remote.origin },
  });
  assert.equal(ticketFavChannels.status, 206);
  const beforeBlockedMedia = requests.length;
  for (const [badPath, options] of [
    [`/__hubs/one/v1/accounts/a/media/asset_1/content?ticket=short`, {}],
    [`/__hubs/one/v1/accounts/a/media/asset_1/content?ticket=${mediaTicket}&ticket=${mediaTicket}`, {}],
    [`/__hubs/one/v1/accounts/a/media/asset_1/content?ticket=${mediaTicket}`, { method: "POST" }],
    [`/__hubs/one/v1/accounts/a/media/asset_1/content?ticket=${mediaTicket}`, { headers: { Origin: "https://untrusted.example" } }],
    [`/__hubs/one/v1/accounts/a/moments/12345/media/64/content?ticket=${mediaTicket}`, {}],
    [`/__hubs/one/v1/accounts/a/favorites/0/channels/content?ticket=${mediaTicket}`, {}],
    [`/__hubs/one/v1/accounts/a/favorites/abc/channels/content?ticket=${mediaTicket}`, {}],
    [`/__hubs/one/v1/accounts/a/threads?ticket=${mediaTicket}`, {}],
    [`/__hubs/one/v1/accounts/../a/media/asset_1/content?ticket=${mediaTicket}`, {}],
  ]) {
    const res = await fetchPreview(`${ready.origin}${badPath}`, options);
    assert.equal(res.status, 401, `expected 401 for ${badPath}`);
  }
  assert.equal(requests.length, beforeBlockedMedia);

  servers[1].closeAllConnections();
  await new Promise((resolve) => servers[1].close(resolve));
  assert.equal((await fetchPreview(`${ready.origin}/__hubs/two/v1/status`, { headers })).status, 500);
  assert.equal((await (await fetchPreview(`${ready.origin}/__hubs/one/v1/status`, { headers })).json()).serverId, "one");
});

test("the native launcher requires private paths outside the workspace", { timeout: 55000 }, async (t) => {
  const localWork = fileURLToPath(new URL("../../../work/", import.meta.url));
  await mkdir(localWork, { recursive: true });
  const inside = await mkdtemp(join(localWork, "preview-fixture-"));
  const outside = await mkdtemp(join(tmpdir(), "preview-fixture-"));
  t.after(async () => {
    await Promise.all([inside, outside].map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const connection = {
    id: "one",
    name: "Synthetic hub",
    server: "http://127.0.0.1:1",
    tokenFile: join(outside, "bearer"),
  };
  await writeFile(connection.tokenFile, "synthetic-preview-fixture", { mode: 0o600 });
  const outsideConfig = join(outside, "connections.json");
  const insideConfig = join(inside, "connections.json");
  for (const config of [insideConfig, outsideConfig]) {
    await writeFile(config, JSON.stringify([connection]), { mode: 0o600 });
  }
  const start = promisify(execFile);
  const rejected = async (config, state) => {
    await assert.rejects(
      start(process.execPath, [launcher, "--connections-file", config, "--state-dir", state], { timeout: 12000 }),
      /Keep preview credentials and state outside the repository/,
    );
  };
  await rejected(insideConfig, outside);
  await rejected(outsideConfig, join(inside, "missing-state"));

  const alias = join(outside, "workspace");
  await symlink(inside, alias, "junction");
  await rejected(outsideConfig, join(alias, "missing-state"));
  const insideToken = join(inside, "hub-token");
  await writeFile(insideToken, "synthetic-preview-fixture", { mode: 0o600 });
  await writeFile(outsideConfig, JSON.stringify([{ ...connection, tokenFile: join(alias, "hub-token") }]));
  await rejected(outsideConfig, outside);
});
