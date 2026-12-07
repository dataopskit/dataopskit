import { z } from 'zod';
import type { Diagnostic, ToolContext, ToolDef, ToolResult } from './types.ts';

// Disable Zod v4 JIT (new Function) so strict CSP (no 'unsafe-eval') never logs violations.
z.config({ jitless: true });

interface ValidationIssue {
  readonly message: string;
  readonly path: readonly PropertyKey[];
}

function issuesToDiagnostics(issues: readonly ValidationIssue[], code: string): Diagnostic[] {
  return issues.map((issue) => ({
    level: 'error',
    code,
    message: issue.message,
    path: issue.path.length > 0 ? issue.path.map(String).join('.') : undefined,
  }));
}

/**
 * Validates input and options against the tool's Zod schemas before invoking tool.run() (D-015).
 * Always returns structured ToolResult diagnostics; never throws raw strings.
 */
export async function executeTool<In, Opt, Out>(
  tool: ToolDef<In, Opt, Out>,
  rawInput: unknown,
  rawOptions: unknown,
  ctx?: Partial<ToolContext>,
): Promise<ToolResult<Out>> {
  const signal = ctx?.signal ?? new AbortController().signal;

  if (signal.aborted) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'ABORTED',
          message: 'Tool execution was cancelled before starting.',
        },
      ],
    };
  }

  const parsedInput = tool.inputSchema.safeParse(rawInput);
  const parsedOptions = tool.optionsSchema.safeParse(rawOptions);

  const validationDiagnostics: Diagnostic[] = [];
  if (!parsedInput.success) {
    validationDiagnostics.push(...issuesToDiagnostics(parsedInput.error.issues, 'INVALID_INPUT'));
  }
  if (!parsedOptions.success) {
    validationDiagnostics.push(...issuesToDiagnostics(parsedOptions.error.issues, 'INVALID_OPTIONS'));
  }

  if (validationDiagnostics.length > 0 || !parsedInput.success || !parsedOptions.success) {
    return { ok: false, diagnostics: validationDiagnostics };
  }

  try {
    return await tool.run(parsedInput.data, parsedOptions.data, {
      engine: ctx?.engine,
      signal,
    });
  } catch (err) {
    if (signal.aborted) {
      return {
        ok: false,
        diagnostics: [
          {
            level: 'error',
            code: 'ABORTED',
            message: 'Tool execution was cancelled.',
          },
        ],
      };
    }
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected tool failure.',
        },
      ],
    };
  }
}
