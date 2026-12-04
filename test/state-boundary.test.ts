import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import envContext from "../src/index.ts";
import { clearEnvMessages } from "../src/messages.ts";
import { clearContributions } from "../src/registry.ts";
import { readToggleState, resetEnabled, toggleEnabled } from "../src/toggle.ts";

/**
 * The state boundary, measured rather than simulated.
 *
 * The toggle's state lives in three places that fail differently: this process's memory, the
 * settings file on disk, and every other process on the machine. A test that models a "restart" by
 * calling `resetEnabled()` or a "second copy of the package" by calling the factory twice can only
 * show that the model agrees with itself. These tests cross the boundaries for real — a second OS
 * process, and a second module instance loaded from a copied tree — because those are the two
 * places a boundary bug has actually been observed (one lane's toggle turning every lane off; a
 * duplicate package disagreeing about whether the extension is on).
 */

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOGGLE_SOURCE = join(PACKAGE_ROOT, "src", "toggle.ts");
const TOGGLE_URL = pathToFileURL(TOGGLE_SOURCE).href;

const SESSION = "boundary-session";
const OTHER = "boundary-other";

let agentDir: string;
const scratch: string[] = [];

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "pi-persist-boundary-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	scratch.push(agentDir);
	clearContributions();
	clearEnvMessages();
	resetEnabled();
});

afterEach(() => {
	for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
	resetEnabled();
});

function writeGlobal(enabled: boolean): void {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ piPersist: { enabled } }, null, 2));
}

/**
 * Run a snippet in a real second process and return what it printed as JSON.
 *
 * Failure is loud on purpose: a child that crashes prints nothing, and "nothing" must never be
 * read as "the property holds".
 */
function inNewProcess(body: string): unknown {
	const result = Bun.spawnSync([process.execPath, "-e", body], {
		cwd: PACKAGE_ROOT,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = result.stderr.toString().trim();
	if (result.exitCode !== 0) {
		throw new Error(`child process exited ${result.exitCode}: ${stderr.slice(0, 600)}`);
	}
	const stdout = result.stdout.toString().trim();
	try {
		return JSON.parse(stdout);
	} catch {
		throw new Error(`child process printed ${JSON.stringify(stdout)} (stderr: ${stderr.slice(0, 600)})`);
	}
}

/** A child that imports the package and reports one read, so each test states its own question. */
function childReads(): unknown {
	return inNewProcess(`
		const toggle = await import(${JSON.stringify(TOGGLE_URL)});
		console.log(JSON.stringify(toggle.readToggleState(${JSON.stringify(SESSION)})));
	`);
}

describe("the state boundary is the process", () => {
	test("a second process does not inherit this process's session state", () => {
		toggleEnabled({ sessionId: SESSION, target: false });
		expect(readToggleState(SESSION)).toEqual({ enabled: false, globalEnabled: true });

		// A new process is a restart: the mark was memory, so the session starts at the default.
		expect(childReads()).toEqual({ enabled: true, globalEnabled: true });
	});

	test("a second process's toggle stays in that process", () => {
		const child = inNewProcess(`
			const toggle = await import(${JSON.stringify(TOGGLE_URL)});
			toggle.toggleEnabled({ sessionId: ${JSON.stringify(OTHER)}, target: false });
			console.log(JSON.stringify(toggle.readToggleState(${JSON.stringify(OTHER)})));
		`);

		expect(child).toEqual({ enabled: false, globalEnabled: true });
		// The child's own state did not cross back: the processes share the settings file, nothing else.
		expect(readToggleState(OTHER)).toEqual({ enabled: true, globalEnabled: true });
	});

	test("a new process obeys the operator's global off and cannot raise it", () => {
		// The global off is on disk, so it is the one thing the two processes do share.
		writeGlobal(false);

		const child = inNewProcess(`
			const toggle = await import(${JSON.stringify(TOGGLE_URL)});
			console.log(JSON.stringify({
				state: toggle.readToggleState(${JSON.stringify(SESSION)}),
				raise: toggle.toggleEnabled({ sessionId: ${JSON.stringify(SESSION)}, target: true }),
			}));
		`);

		expect(child).toEqual({
			state: { enabled: false, globalEnabled: false },
			raise: { enabled: false, globalEnabled: false, changed: false, refused: "global-disabled" },
		});
	});
});

describe("two copies of the package in one process", () => {
	/**
	 * A real second copy: the same source loaded from a different path is a different module
	 * instance, which is what an npm cache copy and a local-path copy are. Calling the factory
	 * twice in one module instance — what the other tests do — does not exercise the shared-state
	 * guard at all.
	 */
	async function copyPackage(): Promise<typeof import("../src/toggle.ts")> {
		const dir = mkdtempSync(join(PACKAGE_ROOT, "test", ".tmp-copy-"));
		scratch.push(dir);
		for (const file of ["toggle.ts", "settings.ts"]) {
			copyFileSync(join(PACKAGE_ROOT, "src", file), join(dir, file));
		}
		return import(pathToFileURL(join(dir, "toggle.ts")).href);
	}

	test("both copies share one session state", async () => {
		const original = await import(TOGGLE_URL);
		const copy = await copyPackage();
		// If these were the same module instance the test below would prove nothing.
		expect(copy).not.toBe(original);

		copy.toggleEnabled({ sessionId: SESSION, target: false });
		expect(readToggleState(SESSION)).toEqual({ enabled: false, globalEnabled: true });

		toggleEnabled({ sessionId: SESSION, target: true });
		expect(copy.readToggleState(SESSION)).toEqual({ enabled: true, globalEnabled: true });
	});

	test("a payload from another version on the shared symbol is replaced, not trusted", async () => {
		const symbol = Symbol.for("pi-persist/toggle/v2");
		const globals = globalThis as unknown as Record<symbol, unknown>;
		// A future version that kept the key but changed the shape. If it were trusted, its "off"
		// mark for the anonymous session would silently disable this copy.
		globals[symbol] = { protocol: "pi-persist/toggle", version: 3, offSessions: new Set([""]) };

		const copy = await copyPackage();
		expect(copy.readToggleState(SESSION)).toEqual({ enabled: true, globalEnabled: true });
		expect((globals[symbol] as { version: number }).version).toBe(2);
	});
});

describe("reload and the global default", () => {
	/** Run the extension factory as `/reload` does: same process, same session, new registration. */
	function loadExtension(): void {
		envContext({
			on: () => () => {},
			registerCommand: () => {},
			getActiveTools: () => [],
		} as unknown as ExtensionAPI);
	}

	test("a reload re-reads the global default and keeps this session's mark", () => {
		writeGlobal(true);
		loadExtension();

		toggleEnabled({ sessionId: SESSION, target: false });
		expect(readToggleState(SESSION)).toEqual({ enabled: false, globalEnabled: true });

		// The operator turns it off everywhere while this session is running.
		writeGlobal(false);
		loadExtension();
		expect(readToggleState(SESSION)).toEqual({ enabled: false, globalEnabled: false });

		// The operator turns it back on: the session's own attenuation survived the reload, so the
		// ceiling moved but the session's choice did not.
		writeGlobal(true);
		loadExtension();
		expect(readToggleState(SESSION)).toEqual({ enabled: false, globalEnabled: true });
	});
});
