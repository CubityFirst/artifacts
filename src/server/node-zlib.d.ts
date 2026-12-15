// The one Node API the Worker uses, through the nodejs_compat flag. workerd implements zlib.crc32 natively, which is
// much faster than CRC-32 in JavaScript over a 200 MB download. Declared here rather than by pulling all of
// @types/node into the server's types, whose globals (Buffer, timers, Response…) clash with the Workers ones.
declare module "node:zlib" {
	/** CRC-32 of `data`, continuing from `value` (the CRC of the bytes before it; 0 to start). */
	export function crc32(data: Uint8Array | string, value?: number): number;
}
