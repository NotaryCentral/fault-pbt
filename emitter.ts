import fs from 'node:fs';
import path from 'node:path';
import type { ExecutedStep, PropertyRunResult } from './scheduler';

export interface EmitJestRegressionOptions {
  /** Import path to the module exporting the spec factory (e.g. `'../lib/mySpec'`). */
  specImportPath: string;
  /** Name of the exported spec factory or spec constant (e.g. `'createMySpec'`). */
  specExportName: string;
  /** Whether `specExportName` is a function to call (`createMySpec()`) or a value. Default `true`. */
  isFactory?: boolean;
  /** Import path to the harness (`checkProperty`). Default `'../harness'`. */
  harnessImportPath?: string;
  /** Optional custom test title override. */
  testTitle?: string;
}

export interface EmitPlaywrightRegressionOptions {
  /**
   * - `'compiled'`: compiles shrunk `DomExplorer` + `FaultBus` steps into plain Playwright code.
   * - `'replay'`: emits a Playwright test that replays `replayChoices` via `explorePage`.
   */
  mode: 'compiled' | 'replay';
  /** Start URL navigated to by the generated test. */
  startUrl: string;
  /** Import path to the harness (`explorePage` / `FaultBus` / `attachFaultBus`). Default `'../harness'`. */
  harnessImportPath?: string;
  /** URL pattern used for FaultBus rules in compiled mode (defaults to matching API routes). */
  faultUrlPattern?: string;
  /** Optional custom test title override. */
  testTitle?: string;
}

export interface WriteArtifactsOptions {
  /** Base filename prefix (defaults to `<specName>-<reason>-seed<seed>`). */
  fileStem?: string;
  jest?: EmitJestRegressionOptions;
  playwright?: EmitPlaywrightRegressionOptions;
}

export interface WrittenArtifacts {
  reportPath: string;
  replayJsonPath: string;
  jestTestPath?: string;
  playwrightTestPath?: string;
}

function toKebab(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'regression';
}

function escapeSingleQuoted(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function formatStepLine(step: ExecutedStep): string {
  const entries = step.context
    ? Object.entries(step.context).filter(([, v]) => v !== undefined && v !== null)
    : [];
  const ctx =
    entries.length > 0 ? ` (${entries.map(([k, v]) => `${k}=${v}`).join(', ')})` : '';
  return `${step.step}. [${step.actor}] ${step.action}${ctx}`;
}

function getTargetEpisode<Obs>(result: PropertyRunResult<Obs>) {
  const episode = result.shrunkEpisode ?? result.originalEpisode;
  if (!episode) {
    throw new Error(`Cannot emit regression artifacts for passing property "${result.specName}"`);
  }
  return episode;
}

/**
 * Generates a compact, bounded (< 60 lines) diagnostic report optimized for both
 * humans and AI coding agents, conforming to `causal-pipeline-tracing`.
 */
export function emitCausalReport<Obs>(result: PropertyRunResult<Obs>): string {
  if (result.ok) {
    return [
      `# Property Passed: ${result.specName}`,
      '',
      result.causalSummary,
      '',
      `- Runs executed: ${result.runsExecuted}`,
      `- Total steps: ${result.totalSteps}`,
      `- Unique states visited: ${result.uniqueStatesVisited}`,
    ].join('\n');
  }

  const episode = getTargetEpisode(result);
  const shrunkChoices = result.shrink?.shrunkChoices ?? episode.recording.choices;
  const shrinkLine = result.shrink
    ? `${result.shrink.originalSteps} -> ${result.shrink.shrunkSteps} steps (${result.shrink.attempts} shrink attempts)`
    : `${episode.steps.length} steps (shrinking disabled)`;

  const stepLines =
    episode.steps.length > 0
      ? episode.steps.slice(0, 30).map(formatStepLine)
      : ['(failed on initial observation before any step executed)'];

  const violationLines = episode.report.violations.slice(0, 5).map((v) => {
    const ctxEntries = Object.entries(v.context).filter(([, val]) => val !== undefined && val !== null);
    const ctxStr =
      ctxEntries.length > 0
        ? ` | ${ctxEntries.map(([k, val]) => `${k}=${val}`).join(' | ')}`
        : '';
    return `- step=${v.step} property=${v.property} kind=${v.kind} reason=${v.reason}${ctxStr}`;
  });

  if (episode.unexpectedError) {
    violationLines.push(`- exception: ${episode.unexpectedError.name}: ${episode.unexpectedError.message}`);
  }

  return [
    `# Property Failure Report: ${result.specName}`,
    '',
    '```text',
    result.causalSummary,
    '```',
    '',
    `- Seed: \`${result.failedSeed}\``,
    `- Shrinking: ${shrinkLine}`,
    `- Replay choices: \`${JSON.stringify(shrunkChoices)}\``,
    '',
    '## Minimal Repro Trace',
    ...stepLines.map((line) => `- ${line}`),
    '',
    '## Violations',
    ...(violationLines.length > 0 ? violationLines : ['- (see unexpected error above)']),
  ].join('\n');
}

/**
 * Generates a standalone deterministic Jest regression test pinning `replayChoices`.
 */
export function emitJestRegression<Obs>(
  result: PropertyRunResult<Obs>,
  options: EmitJestRegressionOptions,
): string {
  const episode = getTargetEpisode(result);
  const choices = result.shrink?.shrunkChoices ?? episode.recording.choices;
  const reason = episode.report.violations[0]?.reason ?? 'property-violation';
  const harnessImport = options.harnessImportPath ?? '../harness';
  const isFactory = options.isFactory ?? true;
  const specExpr = isFactory ? `${options.specExportName}()` : options.specExportName;
  const title =
    options.testTitle ??
    `replays shrunk regression for ${result.specName} (${reason}, seed=${result.failedSeed})`;

  const traceComments = episode.steps.map((step) => `//   ${formatStepLine(step)}`).join('\n');

  return [
    `import { checkProperty } from '${escapeSingleQuoted(harnessImport)}';`,
    `import { ${options.specExportName} } from '${escapeSingleQuoted(options.specImportPath)}';`,
    '',
    `// Auto-generated regression from ${result.causalSummary}`,
    ...(traceComments ? ['// Minimal trace:', traceComments] : []),
    `describe('${escapeSingleQuoted(result.specName)} regression', () => {`,
    `  it('${escapeSingleQuoted(title)}', async () => {`,
    `    await checkProperty(${specExpr}, {`,
    `      seed: ${result.failedSeed ?? 1},`,
    `      replayChoices: ${JSON.stringify(choices)},`,
    `    });`,
    `  });`,
    `});`,
    '',
  ].join('\n');
}

function compileStepToPlaywright(
  step: ExecutedStep,
  faultUrlPattern: string,
): { usesFaultBus: boolean; lines: string[] } {
  const selector = typeof step.context?.selector === 'string' ? step.context.selector : undefined;

  if (step.actor === 'fault-bus') {
    if (step.action === 'arm-next-api-500') {
      return {
        usesFaultBus: true,
        lines: [
          `  faultBus.addRule({`,
          `    url: '${escapeSingleQuoted(faultUrlPattern)}',`,
          `    maxHits: 1,`,
          `    action: { type: 'respond', response: { status: 500, contentType: 'application/json', body: { error: 'Injected 500' } } },`,
          `  });`,
        ],
      };
    }
    if (step.action === 'arm-next-api-abort') {
      return {
        usesFaultBus: true,
        lines: [
          `  faultBus.addRule({`,
          `    url: '${escapeSingleQuoted(faultUrlPattern)}',`,
          `    maxHits: 1,`,
          `    action: { type: 'abort' },`,
          `  });`,
        ],
      };
    }
    return {
      usesFaultBus: true,
      lines: [`  // Fault step: ${formatStepLine(step)}`],
    };
  }

  if ((step.action.startsWith('click:') || step.action.startsWith('toggle:')) && selector) {
    return {
      usesFaultBus: false,
      lines: [`  await page.locator('${escapeSingleQuoted(selector)}').first().click();`],
    };
  }

  if (step.action.startsWith('fill:') && selector) {
    const value =
      typeof step.context?.value === 'string'
        ? step.context.value
        : 'x'.repeat(typeof step.context?.valueLen === 'number' ? Math.min(20, step.context.valueLen) : 4);
    return {
      usesFaultBus: false,
      lines: [
        `  await page.locator('${escapeSingleQuoted(selector)}').first().fill('${escapeSingleQuoted(value)}');`,
      ],
    };
  }

  if (step.action.startsWith('select:') && selector && typeof step.context?.value === 'string') {
    return {
      usesFaultBus: false,
      lines: [
        `  await page.locator('${escapeSingleQuoted(selector)}').first().selectOption('${escapeSingleQuoted(step.context.value)}');`,
      ],
    };
  }

  if (step.action === 'navigate-back') {
    return { usesFaultBus: false, lines: [`  await page.goBack();`] };
  }

  if (step.action === 'reload-page') {
    return { usesFaultBus: false, lines: [`  await page.reload();`] };
  }

  return {
    usesFaultBus: false,
    lines: [`  // Uncompiled custom step: ${formatStepLine(step)}`],
  };
}

/**
 * Generates a standalone Playwright `.e2e.ts` regression test from a shrunk failure.
 */
export function emitPlaywrightRegression<Obs>(
  result: PropertyRunResult<Obs>,
  options: EmitPlaywrightRegressionOptions,
): string {
  const episode = getTargetEpisode(result);
  const choices = result.shrink?.shrunkChoices ?? episode.recording.choices;
  const reason = episode.report.violations[0]?.reason ?? 'ui-violation';
  const harnessImport = options.harnessImportPath ?? '../harness';
  const faultUrlPattern = options.faultUrlPattern ?? '**/api/**';
  const title =
    options.testTitle ??
    `${result.specName}: shrunk regression (${reason}, seed=${result.failedSeed})`;

  if (options.mode === 'replay') {
    const hasFaultStep = episode.steps.some((s) => s.actor === 'fault-bus');
    return [
      `import { test } from '@playwright/test';`,
      `import { explorePage } from '${escapeSingleQuoted(harnessImport)}';`,
      '',
      `// Auto-generated replay regression from ${result.causalSummary}`,
      `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
      `  await explorePage({`,
      `    page,`,
      `    startUrl: '${escapeSingleQuoted(options.startUrl)}',`,
      `    seed: ${result.failedSeed ?? 1},`,
      `    replayChoices: ${JSON.stringify(choices)},`,
      ...(hasFaultStep
        ? [
            `    faultInjection: { enabled: true, urlPattern: '${escapeSingleQuoted(faultUrlPattern)}' },`,
          ]
        : []),
      `    throwOnFailure: true,`,
      `  });`,
      `});`,
      '',
    ].join('\n');
  }

  // Compiled plain Playwright mode: zero PBT runtime needed to execute the regression.
  const compiledSteps = episode.steps.map((step) => compileStepToPlaywright(step, faultUrlPattern));
  const usesFaultBus = compiledSteps.some((s) => s.usesFaultBus);

  const imports = [`import { expect, test } from '@playwright/test';`];
  if (usesFaultBus) {
    imports.push(`import { attachFaultBus, FaultBus } from '${escapeSingleQuoted(harnessImport)}';`);
  }

  const bodyLines: string[] = [
    `  const pageErrors: string[] = [];`,
    `  const consoleErrors: string[] = [];`,
    `  page.on('pageerror', (err) => pageErrors.push(err.message));`,
    `  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });`,
  ];

  if (usesFaultBus) {
    bodyLines.push(
      `  const faultBus = new FaultBus();`,
      `  const faultAttachment = await attachFaultBus(page, faultBus, { urlPattern: '${escapeSingleQuoted(faultUrlPattern)}', defaultCorsHeaders: true });`,
      `  try {`,
    );
  }

  const indent = usesFaultBus ? '  ' : '';
  bodyLines.push(`${indent}  await page.goto('${escapeSingleQuoted(options.startUrl)}', { waitUntil: 'domcontentloaded' });`);

  for (const [idx, compiled] of compiledSteps.entries()) {
    bodyLines.push(`${indent}  // Step ${idx + 1}: ${formatStepLine(episode.steps[idx])}`);
    for (const line of compiled.lines) {
      bodyLines.push(`${indent}${line}`);
    }
  }

  bodyLines.push(
    `${indent}  expect(pageErrors).toEqual([]);`,
    `${indent}  expect(consoleErrors).toEqual([]);`,
  );

  if (usesFaultBus) {
    bodyLines.push(`  } finally {`, `    await faultAttachment.dispose();`, `  }`);
  }

  return [
    ...imports,
    '',
    `// Auto-compiled standalone regression from ${result.causalSummary}`,
    `test('${escapeSingleQuoted(title)}', async ({ page }) => {`,
    ...bodyLines,
    `});`,
    '',
  ].join('\n');
}

/**
 * Writes the causal report, machine-readable replay JSON, and optional generated
 * Jest/Playwright regression test files into `outDir`.
 */
export function writeRegressionArtifacts<Obs>(
  result: PropertyRunResult<Obs>,
  outDir: string,
  options: WriteArtifactsOptions = {},
): WrittenArtifacts {
  const episode = getTargetEpisode(result);
  const reason = episode.report.violations[0]?.reason ?? 'failure';
  const stem =
    options.fileStem ??
    `${toKebab(result.specName)}-${toKebab(reason)}-seed${result.failedSeed ?? 0}`;

  fs.mkdirSync(outDir, { recursive: true });

  const reportPath = path.join(outDir, `${stem}.report.md`);
  fs.writeFileSync(reportPath, emitCausalReport(result) + '\n', 'utf8');

  const replayJsonPath = path.join(outDir, `${stem}.replay.json`);
  fs.writeFileSync(
    replayJsonPath,
    JSON.stringify(
      {
        specName: result.specName,
        seed: result.failedSeed,
        causalSummary: result.causalSummary,
        replayChoices: result.shrink?.shrunkChoices ?? episode.recording.choices,
        steps: episode.steps,
        violations: episode.report.violations,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  let jestTestPath: string | undefined;
  if (options.jest) {
    jestTestPath = path.join(outDir, `${stem}.regression.test.ts`);
    fs.writeFileSync(jestTestPath, emitJestRegression(result, options.jest), 'utf8');
  }

  let playwrightTestPath: string | undefined;
  if (options.playwright) {
    playwrightTestPath = path.join(outDir, `${stem}.regression.e2e.ts`);
    fs.writeFileSync(playwrightTestPath, emitPlaywrightRegression(result, options.playwright), 'utf8');
  }

  return {
    reportPath,
    replayJsonPath,
    jestTestPath,
    playwrightTestPath,
  };
}
