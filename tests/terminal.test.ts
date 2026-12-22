import { test, expect } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Apple's Terminal ignores the codes that save and restore the cursor. Where the cursor is when
// the dashboard opens is therefore where the prompt appears after quitting.
test("the dashboard does not move the cursor before it switches to its own screen", async () => {
  const home = mkdtempSync(join(tmpdir(), "domain-sniper-terminal-"));
  const app = Bun.spawn(["python3", "-c", `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0: os.execvp(sys.argv[1], [sys.argv[1], "src/index.tsx"])
out = b""; end = time.time() + 15
while b"?1049h" not in out and time.time() < end:
    if select.select([fd], [], [], .1)[0]: out += os.read(fd, 65536)
os.kill(pid, 9)
sys.stdout.buffer.write(out)
`, process.execPath], { cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: home, TERM: "xterm-256color" }, stdout: "pipe" });
  const output = await new Response(app.stdout).text();
  const [before, after] = output.split("\x1b[?1049h");
  expect(after).toBeDefined();
  expect(before).not.toMatch(/\x1b\[[\d;]*[HfABCDEFGd]/);
}, 20_000);
