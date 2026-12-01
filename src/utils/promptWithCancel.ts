import inquirer from "inquirer";
import type { Answers } from "inquirer";
import type { CommandModule } from "yargs";

/**
 * Thrown when the user backs out of a prompt: `reason` is "escape" for the Escape key
 * and "interrupt" for Ctrl+C. Nothing has been deleted by the prompt that threw it.
 */
export class PromptCancelledError extends Error {
  override name = "PromptCancelledError";
  readonly reason: "escape" | "interrupt";

  constructor(reason: "escape" | "interrupt") {
    super(reason === "escape" ? "Operation cancelled by user" : "Operation interrupted by user");
    this.reason = reason;
  }
}

/** Exit code for Ctrl+C, following the shell convention of 128 + SIGINT. */
export const INTERRUPTED_EXIT_CODE = 130;

interface PromptStreams {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Runs inquirer prompts, adding Escape as a way to cancel.
 *
 * Escape aborts the prompt through inquirer's own AbortSignal support, so inquirer closes its
 * readline, restores the terminal and releases stdin. Escape and Ctrl+C both reject with
 * {@link PromptCancelledError}.
 */
export async function promptWithCancel<A extends Answers>(
  questions: unknown,
  streams: PromptStreams = {},
): Promise<A> {
  // Without a terminal inquirer can't take an answer: it waits, then reports Ctrl+C as the process
  // exits, which would read as "interrupted by user". Say what's actually needed instead.
  if (!streams.input && !process.stdin.isTTY) {
    throw new Error(
      "Interactive selection needs a terminal. Use --dry-run to preview, or --force to delete without asking.",
    );
  }

  const input = streams.input ?? process.stdin;
  const controller = new AbortController();

  // readline (created by inquirer) decodes keypresses on its input stream. Listening here does
  // not start reading stdin by itself, so this adds nothing that could keep the process alive.
  const onKeypress = (_str: string, key: { name?: string } | undefined) => {
    if (key?.name === "escape") {
      controller.abort();
    }
  };
  input.on("keypress", onKeypress);

  try {
    const prompt = inquirer.createPromptModule({ ...streams, signal: controller.signal });
    // The questions are built by our own commands; inquirer's question types are too generic to infer here.
    return (await prompt(questions as any)) as A;
  } catch (error) {
    if (error instanceof Error) {
      if (error.name === "AbortPromptError" && controller.signal.aborted) {
        throw new PromptCancelledError("escape");
      }
      if (error.name === "ExitPromptError") {
        throw new PromptCancelledError("interrupt");
      }
    }
    throw error;
  } finally {
    input.removeListener("keypress", onKeypress);
  }
}

/**
 * Wraps a top-level command so a cancelled prompt ends it quietly instead of being reported
 * as a failure: Escape exits 0 (the user chose not to delete anything), Ctrl+C exits 130.
 */
export function withCancelHandling(command: CommandModule): CommandModule {
  const { handler } = command;
  if (!handler) {
    return command;
  }
  return {
    ...command,
    handler: async args => {
      try {
        await handler(args);
      } catch (error) {
        if (!(error instanceof PromptCancelledError)) {
          throw error;
        }
        console.log(`\n${error.message}.`);
        if (error.reason === "interrupt") {
          process.exitCode = INTERRUPTED_EXIT_CODE;
        }
      }
    },
  };
}
