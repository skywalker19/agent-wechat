import assert from "node:assert/strict";
import dns, { type LookupAddress, type LookupAllOptions } from "node:dns";
import { createServer } from "node:http";
import test from "node:test";
import undici, { MockAgent, type RequestInit } from "undici";
import { publicAttachmentLookup, withPublicAttachment } from "./outbound-http.ts";

test("attachment lookup passes all approved addresses to the dialer and rejects mixed answers", async (t) => {
  const publicAddresses = [
    { address: "8.8.8.8", family: 4 },
    { address: "2001:4860:4860::8888", family: 6 },
  ];
  let addresses: LookupAddress[] = publicAddresses;
  t.mock.method(dns, "lookup", (host: string, options: LookupAllOptions, callback: (error: null, results: LookupAddress[]) => void) => {
    assert.equal(host, "public.example");
    assert.equal(options.all, true);
    callback(null, addresses);
  });
  const lookup = publicAttachmentLookup();
  const dial = (all: boolean) =>
    new Promise((resolve, reject) => {
      lookup("public.example", { all, family: 0 }, (error, result) => (error ? reject(error) : resolve(result)));
    });
  assert.deepEqual(await dial(true), publicAddresses);
  assert.equal(await dial(false), publicAddresses[0].address);
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.1.1", "::1", "::ffff:10.0.0.1", "fe80::1", "fd00::1"]) {
    addresses = [...publicAddresses, { address, family: address.includes(":") ? 6 : 4 }];
    await assert.rejects(dial(true), /only to public addresses/);
  }
  addresses = [];
  await assert.rejects(dial(true), /only to public addresses/);
});

test("the actual attachment client stops private literals and private DNS answers before HTTP", async (t) => {
  let received = 0;
  const server = createServer((_req, res) => {
    received++;
    res.end("synthetic attachment");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const resolver = t.mock.method(dns, "lookup", (_host: string, options: LookupAllOptions, callback: (error: null, results: LookupAddress[]) => void) => {
    assert.equal(options.all, true);
    callback(null, [{ address: "127.0.0.1", family: 4 }]);
  });

  const load = (host: string) =>
    withPublicAttachment(new URL(`http://${host}:${address.port}/attachment`), AbortSignal.timeout(3000), async () => assert.fail("private response"));
  await assert.rejects(load("127.0.0.1"), /public address/);
  await assert.rejects(load("[::ffff:127.0.0.1]"), /public address/);
  await assert.rejects(load("attachment.example"), { cause: new Error("Native outbound source must resolve only to public addresses") });
  assert.equal(resolver.mock.callCount(), 1);
  assert.equal(received, 0);
});

test("attachment downloads use a dedicated dispatcher and reject redirects", async (t) => {
  const mock = new MockAgent();
  mock.disableNetConnect();
  t.after(() => mock.close());
  const origin = "https://attachment.example";
  const server = mock.get(origin);
  server.intercept({ path: "/attachment" }).reply(200, "synthetic attachment");
  server.intercept({ path: "/redirect" }).reply(302, "", { headers: { location: "/attachment" } });
  const realFetch = undici.fetch;
  t.mock.method(undici, "fetch", (url: URL, options: RequestInit) => {
    assert.ok(options.dispatcher);
    return realFetch(url, { ...options, dispatcher: mock });
  });
  const load = (path: string) => withPublicAttachment(new URL(path, origin), AbortSignal.timeout(3000), (response) => response.text());
  await assert.rejects(load("/redirect"), TypeError);
  assert.equal(await load("/attachment"), "synthetic attachment");
  mock.assertNoPendingInterceptors();
});
