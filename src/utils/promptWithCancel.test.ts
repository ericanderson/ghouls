import inquirer from "inquirer";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandModule } from "yargs";
import {
  INTERRUPTED_EXIT_CODE,
  PromptCancelledError,
  promptWithCancel,
  withCancelHandling,
} from "./promptWithCancel.js";

const ESCAPE = "\x1b";
const CTRL_C = "\x03";
const ENTER = "\r";

// These tests drive a real inquirer checkbox through fake terminal streams, so they fail if the
// prompt is left running (still reading its input) after it is cancelled.
describe("promptWithCancel", () => {
  let input: PassThrough;
  let output: Writable;

  const ask = () =>
    promptWithCancel<{ branches: string[] }>(
      [
        {
          type: "checkbox",
          name: "branches",
          message: "Select branches to delete:",
          choices: [
            { name: "feature-1", value: "feature-1", checked: true },
            { name: "feature-2", value: "feature-2", checked: true },
          ],
        },
      ],
      { input, output },
    );

  const press = (key: string) => input.write(key);

  // Once the prompt has really closed, inquirer's readline has stopped listening and paused the input
  const expectPromptClosed = () => {
    expect(input.listenerCount("keypress")).toBe(0);
    expect(input.readableFlowing).toBe(false);
  };

  beforeEach(() => {
    input = new PassThrough();
    output = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the answers when the user confirms", async () => {
    const answers = ask();
    press(ENTER);

    await expect(answers).resolves.toEqual({ branches: ["feature-1", "feature-2"] });
    expectPromptClosed();
  });

  it("closes the prompt and rejects with an escape cancel when Escape is pressed", async () => {
    const answers = ask();
    press(ESCAPE);

    await expect(answers).rejects.toEqual(expect.objectContaining({ name: "PromptCancelledError", reason: "escape" }));
    expectPromptClosed();
  });

  it("ignores later keys once Escape has closed the prompt", async () => {
    const answers = ask();
    press(ESCAPE);
    await expect(answers).rejects.toBeInstanceOf(PromptCancelledError);

    // A late Enter must not reach a prompt that is still listening
    press(ENTER);
    expectPromptClosed();
  });

  it("rejects with an interrupt cancel on Ctrl+C", async () => {
    const answers = ask();
    press(CTRL_C);

    await expect(answers).rejects.toEqual(
      expect.objectContaining({ name: "PromptCancelledError", reason: "interrupt" }),
    );
    expectPromptClosed();
  });

  it("aborts the prompt through the signal it hands to inquirer", async () => {
    let signal: AbortSignal | undefined;
    vi.spyOn(inquirer, "createPromptModule").mockImplementation(
      ((options: any) => {
        signal = options?.signal;
        // A fake prompt that only ever finishes by being aborted
        return () =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => {
              reject(Object.assign(new Error("Prompt was aborted"), { name: "AbortPromptError" }));
            });
          });
      }) as any,
    );

    const answers = ask();
    input.emit("keypress", ESCAPE, { name: "escape" });

    await expect(answers).rejects.toBeInstanceOf(PromptCancelledError);
    expect(signal?.aborted).toBe(true);
    expect(input.listenerCount("keypress")).toBe(0);
  });

  it("passes other prompt errors through and stops listening for Escape", async () => {
    vi.spyOn(inquirer, "createPromptModule").mockReturnValue(
      (() => Promise.reject(new Error("boom"))) as unknown as ReturnType<typeof inquirer.createPromptModule>,
    );

    await expect(ask()).rejects.toThrow("boom");
    expect(input.listenerCount("keypress")).toBe(0);
  });
});

describe("withCancelHandling", () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  const commandThatThrows = (error: unknown): CommandModule => ({
    command: "test",
    describe: "test",
    handler: async () => {
      throw error;
    },
  });

  const run = (command: CommandModule) => command.handler!({ _: [], $0: "ghouls" });

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("ends quietly with exit code 0 when the user presses Escape", async () => {
    await expect(run(withCancelHandling(commandThatThrows(new PromptCancelledError("escape"))))).resolves
      .toBeUndefined();

    expect(process.exitCode).toBeUndefined();
    expect(consoleLogSpy).toHaveBeenCalledWith("\nOperation cancelled by user.");
  });

  it("sets exit code 130 on Ctrl+C", async () => {
    await run(withCancelHandling(commandThatThrows(new PromptCancelledError("interrupt"))));

    expect(process.exitCode).toBe(INTERRUPTED_EXIT_CODE);
    expect(INTERRUPTED_EXIT_CODE).toBe(130);
  });

  it("rethrows any other error so yargs still reports it as a failure", async () => {
    await expect(run(withCancelHandling(commandThatThrows(new Error("real failure"))))).rejects.toThrow(
      "real failure",
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps the rest of the command definition", () => {
    const command = commandThatThrows(new Error("unused"));
    expect(withCancelHandling(command)).toEqual(expect.objectContaining({ command: "test", describe: "test" }));
  });
});

describe("promptWithCancel without a terminal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails with a clear message instead of a fake Ctrl+C when stdin is not a TTY", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
    const createPromptModule = vi.spyOn(inquirer, "createPromptModule");

    await expect(promptWithCancel([{ type: "checkbox", name: "x", message: "x", choices: [] }])).rejects.toThrow(
      "Interactive selection needs a terminal",
    );
    expect(createPromptModule).not.toHaveBeenCalled();
  });
});
