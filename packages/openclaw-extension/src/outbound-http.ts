import dns, { type LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import undici, { type Response } from "undici";

const publicIpv6Prefix = ipaddr.IPv6.parse("2000::");

function isPublic(address: string): boolean {
  if (!isIP(address) || address.includes("%")) return false;
  const ip = ipaddr.process(address);
  if (ip.range() !== "unicast") return false;
  // Native IPv6 destinations must be in global unicast space. Mapped IPv4
  // addresses are already reduced to IPv4 by ipaddr.process().
  return ip instanceof ipaddr.IPv4 || ip.match(publicIpv6Prefix, 3);
}

export function publicAttachmentLookup(): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, "", 0);
      if (!addresses.length || addresses.some(({ address, family }) => isIP(address) !== family || !isPublic(address))) {
        return callback(new Error("Native outbound source must resolve only to public addresses"), "", 0);
      }
      // Node dials these exact addresses, keeping the URL hostname for HTTP and TLS.
      if (options.all) return callback(null, addresses);
      const selected = addresses[0];
      return callback(null, selected.address, selected.family);
    });
  };
}

export async function withPublicAttachment<T>(url: URL, signal: AbortSignal, consume: (response: Response) => Promise<T>): Promise<T> {
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("Native outbound source requires an HTTP(S) URL without credentials");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) && !isPublic(hostname)) throw new Error("Native outbound source must use a public address");
  // Use a request-local, direct dispatcher. Its lookup supplies the dial
  // addresses, and the URL still supplies the HTTP host and TLS server name.
  const dispatcher = new undici.Agent({ connect: { lookup: publicAttachmentLookup() } });
  const options = { dispatcher, redirect: "error" as const, signal };
  try {
    const response = await undici.fetch(url, options);
    if (!response.ok) throw new Error(`Native outbound source unavailable (${response.status})`);
    return await consume(response);
  } finally {
    await dispatcher.destroy();
  }
}
