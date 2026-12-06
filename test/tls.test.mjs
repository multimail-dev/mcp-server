// Transport policy tests. Run via `bun run test` (builds first, then node --test).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import tls from "node:tls";
import {
	PQ_TLS_OPTIONS,
	assertAllowedUrl,
	isAllowedUrl,
	multimailFetch,
} from "../dist/tls.js";

// Self-signed loopback cert, generated per run so no key material is committed.
let key;
let cert;
before(() => {
	const dir = mkdtempSync(join(tmpdir(), "mm-tls-"));
	execFileSync(
		"openssl",
		[
			"req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
			"-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
			"-days", "1", "-subj", "/CN=127.0.0.1",
			"-addext", "subjectAltName=IP:127.0.0.1",
		],
		{ stdio: "ignore" },
	);
	key = readFileSync(join(dir, "key.pem"));
	cert = readFileSync(join(dir, "cert.pem"));
	rmSync(dir, { recursive: true, force: true });
});

const servers = [];
after(() => {
	for (const s of servers) s.close();
});

async function startHttps(serverTls) {
	const server = https.createServer({ key, cert, ...serverTls }, (_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"ok":true}');
	});
	servers.push(server);
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return `https://127.0.0.1:${server.address().port}/v1/ping`;
}

describe("TLS 1.3 + X25519MLKEM768 key exchange", () => {
	test("negotiates X25519MLKEM768 with a PQ-capable TLS 1.3 server", async () => {
		const url = new URL(await startHttps({ ecdhCurve: "X25519MLKEM768:X25519" }));
		const { protocol, group } = await new Promise((resolve, reject) => {
			const s = tls.connect(
				{ host: url.hostname, port: Number(url.port), ca: cert, ...PQ_TLS_OPTIONS },
				() => {
					resolve({ protocol: s.getProtocol(), group: s.getEphemeralKeyInfo().name });
					s.end();
				},
			);
			s.on("error", reject);
		});
		assert.equal(protocol, "TLSv1.3");
		// Node 24.7.0 (OpenSSL 3.5.2) returns {} from getEphemeralKeyInfo() for the
		// hybrid group; newer releases name it. The next test proves the group on both.
		if (group !== undefined) assert.equal(group, "X25519MLKEM768");

		const res = await multimailFetch(url, {}, { ca: cert });
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true });
	});

	test("completes a request against a server that offers only X25519MLKEM768", async () => {
		const url = await startHttps({ minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768" });
		const res = await multimailFetch(url, {}, { ca: cert });
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true });
	});

	test("rejects a TLS 1.2-only server", async () => {
		const url = await startHttps({ maxVersion: "TLSv1.2" });
		await assert.rejects(multimailFetch(url, {}, { ca: cert }));
	});

	for (const curve of ["X25519", "P-256", "P-384"]) {
		test(`rejects a classical-only ${curve} server`, async () => {
			const url = await startHttps({ minVersion: "TLSv1.3", ecdhCurve: curve });
			await assert.rejects(multimailFetch(url, {}, { ca: cert }));
		});
	}

	test("still verifies the server certificate", async () => {
		const url = await startHttps({});
		await assert.rejects(multimailFetch(url), /self[- ]signed|certificate/i);
	});
});

describe("URL policy", () => {
	test("accepts https and loopback http only", () => {
		for (const ok of [
			"https://api.multimail.dev",
			"http://localhost:8787",
			"http://127.0.0.1:3000/x",
			"http://[::1]:3000",
		]) {
			assert.equal(isAllowedUrl(ok), true, ok);
		}
		for (const bad of [
			"http://api.multimail.dev",
			"http://10.0.0.5",
			"http://127.0.0.1.evil.com",
			"http://localhost.evil.com",
			"ftp://api.multimail.dev",
			"not a url",
		]) {
			assert.equal(isAllowedUrl(bad), false, bad);
		}
		assert.throws(
			() => assertAllowedUrl("http://api.multimail.dev", "MULTIMAIL_API_URL"),
			/MULTIMAIL_API_URL must use https/,
		);
	});

	test("multimailFetch refuses non-loopback http before connecting", async () => {
		await assert.rejects(multimailFetch("http://example.com/"), /must use https/);
	});

	test("multimailFetch allows a plain-http loopback server", async () => {
		const server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				res.writeHead(201, { "content-type": "application/json" });
				res.end(JSON.stringify({ method: req.method, body: JSON.parse(body) }));
			});
		});
		servers.push(server);
		await new Promise((r) => server.listen(0, "127.0.0.1", r));
		const res = await multimailFetch(`http://127.0.0.1:${server.address().port}/v1/x`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ a: 1 }),
		});
		assert.equal(res.status, 201);
		assert.equal(res.ok, true);
		assert.deepEqual(await res.json(), { method: "POST", body: { a: 1 } });
	});
});

describe("server startup", () => {
	test("refuses a non-loopback http MULTIMAIL_API_URL", () => {
		const out = (() => {
			try {
				execFileSync(process.execPath, ["dist/index.js"], {
					env: { ...process.env, MULTIMAIL_API_URL: "http://api.multimail.dev", MULTIMAIL_API_KEY: "" },
					stdio: ["ignore", "pipe", "pipe"],
					timeout: 10_000,
				});
				return "exited 0";
			} catch (e) {
				return String(e.stderr);
			}
		})();
		assert.match(out, /MULTIMAIL_API_URL must use https/);
	});
});
