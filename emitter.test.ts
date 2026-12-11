import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import ts from 'typescript';
import {
  emitCausalReport,
  emitJestRegression,
  emitPlaywrightRegression,
  writeRegressionArtifacts,
  type PropertyRunResult,
} from './index';

function makeFailingDomResult(): PropertyRunResult<any> {
  return {
    ok: false,
    specName: 'dom-explorer',
    runsExecuted: 3,
    totalSteps: 19,
    uniqueStatesVisited: 5,
    failedSeed: 7,
    causalSummary:
      '[DOM-EXPLORER-TRACE] 1 -> 2 -> 3 [FAIL] reason=uncaught-page-error | seed=7 | steps=3 | originalSteps=6',
    shrink: {
      originalChoices: [0, 1, 2, 0, 1, 2],
      shrunkChoices: [2, 0, 2],
      originalSpans: [],
      shrunkSpans: [],
      originalSteps: 6,
      shrunkSteps: 3,
      attempts: 11,
      improved: true,
    },
    shrunkEpisode: {
      ok: false,
      seed: 7,
      steps: [
        { step: 1, actor: 'fault-bus', action: 'arm-next-api-500', context: { fault: '500' } },
        {
          step: 2,
          actor: 'browser',
          action: 'click:Open Panel',
          context: { selector: '[data-testid="open"]', label: 'Open Panel' },
        },
        {
          step: 3,
          actor: 'browser',
          action: 'click:Save',
          context: { selector: '[data-testid="save"]', label: 'Save' },
        },
      ],
      recording: { seed: 7, choices: [2, 0, 2], spans: [] },
      report: {
        ok: false,
        steps: 3,
        violations: [
          {
            property: 'no-uncaught-page-errors',
            kind: 'always',
            step: 3,
            timestamp: 1000,
            reason: 'uncaught-page-error',
            context: { count: 1, first: 'Unhandled 500 crash on save' },
          },
        ],
        pendingObligations: [],
        traceLines: [],
        causalSummary:
          '[DOM-EXPLORER-TRACE] 1 -> 2 -> 3 [FAIL] reason=uncaught-page-error | seed=7 | steps=3 | originalSteps=6',
      },
    },
  };
}

describe('Stage 5: Emitter (Causal Reports + Standalone Jest/Playwright Regressions)', () => {
  it('emits a bounded causal report containing summary, shrinking stats, trace, and replay choices', () => {
    const report = emitCausalReport(makeFailingDomResult());
    expect(report).toContain('[DOM-EXPLORER-TRACE] 1 -> 2 -> 3 [FAIL] reason=uncaught-page-error');
    expect(report).toContain('6 -> 3 steps (11 shrink attempts)');
    expect(report).toContain('Replay choices: `[2,0,2]`');
    expect(report).toContain('1. [fault-bus] arm-next-api-500 (fault=500)');
    expect(report).toContain('3. [browser] click:Save (selector=[data-testid="save"], label=Save)');
    expect(report.split('\n').length).toBeLessThan(40);
  });

  it('emits valid TypeScript for a standalone Jest regression test', () => {
    const source = emitJestRegression(makeFailingDomResult(), {
      specImportPath: '../lib/bookingLinksDualSpec',
      specExportName: 'createBookingLinksPortableSpec',
      harnessImportPath: '../harness',
    });

    expect(source).toContain('replayChoices: [2,0,2]');
    expect(source).toContain('checkProperty(createBookingLinksPortableSpec()');

    // Prove emitted TS parses and compiles cleanly with esbuild.
    const compiled = esbuild.transformSync(source, { loader: 'ts', format: 'cjs' });
    expect(compiled.warnings).toEqual([]);
    expect(compiled.code).toContain('replayChoices');
  });

  it('emits valid TypeScript for Playwright regressions in both compiled and replay modes', () => {
    const compiledSource = emitPlaywrightRegression(makeFailingDomResult(), {
      mode: 'compiled',
      startUrl: 'http://127.0.0.1:3000/settings',
      faultUrlPattern: '**/api/v1/**',
    });

    expect(compiledSource).toContain("import { expect, test } from '@playwright/test';");
    expect(compiledSource).toContain("import { attachFaultBus, FaultBus } from '../harness';");
    expect(compiledSource).toContain("await page.goto('http://127.0.0.1:3000/settings'");
    expect(compiledSource).toContain("await page.locator('[data-testid=\"open\"]').first().click();");
    expect(compiledSource).toContain("await page.locator('[data-testid=\"save\"]').first().click();");
    expect(compiledSource).toContain('expect(pageErrors).toEqual([]);');
    expect(compiledSource).toContain('await faultAttachment.dispose();');

    const compiledJs = esbuild.transformSync(compiledSource, { loader: 'ts', format: 'cjs' });
    expect(compiledJs.warnings).toEqual([]);

    const replaySource = emitPlaywrightRegression(makeFailingDomResult(), {
      mode: 'replay',
      startUrl: 'http://127.0.0.1:3000/settings',
      faultUrlPattern: '**/api/v1/**',
    });
    expect(replaySource).toContain('replayChoices: [2,0,2]');
    expect(replaySource).toContain('explorePage({');

    const replayJs = esbuild.transformSync(replaySource, { loader: 'ts', format: 'cjs' });
    expect(replayJs.warnings).toEqual([]);
  });

  it('writes report, replay JSON, Jest test, and Playwright test artifacts to disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-emitter-'));
    try {
      const written = writeRegressionArtifacts(makeFailingDomResult(), tmpDir, {
        jest: {
          specImportPath: '../lib/mySpec',
          specExportName: 'createMySpec',
        },
        playwright: {
          mode: 'compiled',
          startUrl: 'http://127.0.0.1:3000',
        },
      });

      expect(fs.existsSync(written.reportPath)).toBe(true);
      expect(fs.existsSync(written.replayJsonPath)).toBe(true);
      expect(fs.existsSync(written.jestTestPath!)).toBe(true);
      expect(fs.existsSync(written.playwrightTestPath!)).toBe(true);

      const replayJson = JSON.parse(fs.readFileSync(written.replayJsonPath, 'utf8'));
      expect(replayJson.replayChoices).toEqual([2, 0, 2]);
      expect(replayJson.steps).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('OSS Extractability Boundary Guard', () => {
  const harnessDir = __dirname;
  const sourceFiles = fs
    .readdirSync(harnessDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));

  const coreOnlyFiles = new Set([
    'core.ts',
    'types.ts',
    'faultBus.ts',
    'temporal.ts',
    'choiceStream.ts',
    'shrinker.ts',
    'scheduler.ts',
    'driver.ts',
    'virtualClock.ts',
    'emitter.ts',
  ]);

  it('keeps all harness source modules strictly free of repository-domain imports', () => {
    for (const file of sourceFiles) {
      const content = fs.readFileSync(path.join(harnessDir, file), 'utf8');
      const sf = ts.createSourceFile(file, content, ts.ScriptTarget.ES2022, true);
      const specifiers: string[] = [];
      sf.forEachChild((node) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          specifiers.push(node.moduleSpecifier.text);
        }
      });
      for (const spec of specifiers) {
        const isLocal = spec.startsWith('./');
        const isNodeBuiltin = spec.startsWith('node:');
        const isPlaywright = spec === '@playwright/test';
        expect({ file, spec, allowed: isLocal || isNodeBuiltin || isPlaywright }).toEqual({
          file,
          spec,
          allowed: true,
        });
        if (coreOnlyFiles.has(file)) {
          expect({ file, spec, noPlaywrightInCore: !isPlaywright }).toEqual({
            file,
            spec,
            noPlaywrightInCore: true,
          });
        }
      }
    }
  });
});
