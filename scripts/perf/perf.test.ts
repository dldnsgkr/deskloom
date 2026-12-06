import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const awk = (file: string, vars: Record<string, string | number>, input = '/dev/null') =>
  execFileSync('awk', [...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-f', file, input], { encoding: 'utf8' }).trim();

// awk is a macOS measurement tool; the Windows runner may not have it.
describe.skipIf(process.platform === 'win32')('parse-top.awk', () => {
  it('sums the given pids per sample, skips the first sample, ignores other pids', () => {
    // 표본 2: cpu 3.0, mem 100+40=140 / 표본 3: cpu 4.0, mem 1024+50=1074
    expect(awk('scripts/perf/parse-top.awk', { pids: '101,202' }, 'scripts/perf/fixtures/top-sample.txt'))
      .toBe('avg_cpu=3.50 max_mem_mb=1074.0');
  });
});

describe.skipIf(process.platform === 'win32')('parse-top.awk without matches', () => {
  it('reports NA when no sample contains any of the pids', () => {
    expect(awk('scripts/perf/parse-top.awk', { pids: '999' }, 'scripts/perf/fixtures/top-sample.txt'))
      .toBe('avg_cpu=NA max_mem_mb=NA');
  });
  it('reports NA for empty input', () => {
    expect(awk('scripts/perf/parse-top.awk', { pids: '101' })).toBe('avg_cpu=NA max_mem_mb=NA');
  });
});

describe.skipIf(process.platform === 'win32')('parse-top.awk sample counts', () => {
  it('adds the number of samples used and of samples without any pid when counts=1', () => {
    expect(awk('scripts/perf/parse-top.awk', { pids: '101,202', counts: 1 }, 'scripts/perf/fixtures/top-sample.txt'))
      .toBe('avg_cpu=3.50 max_mem_mb=1074.0 samples=2 empty=0');
  });
  it('counts a later sample without the pid as empty and leaves it out', () => {
    // 303은 표본 2에만 있다: 표본 3은 비어 있다.
    expect(awk('scripts/perf/parse-top.awk', { pids: '303', counts: 1 }, 'scripts/perf/fixtures/top-sample.txt'))
      .toBe('avg_cpu=9.00 max_mem_mb=500.0 samples=1 empty=1');
  });
  it('keeps NA when nothing matched', () => {
    expect(awk('scripts/perf/parse-top.awk', { pids: '999', counts: 1 }, 'scripts/perf/fixtures/top-sample.txt'))
      .toBe('avg_cpu=NA max_mem_mb=NA samples=0 empty=2');
  });
});

describe.skipIf(process.platform === 'win32')('verdict.awk', () => {
  const v = (state: string, cpu: number, mem: number) => awk('scripts/perf/verdict.awk', { state, cpu, mem });
  it('paused needs cpu strictly under 1%', () => { expect(v('paused', 0.99, 120)).toBe('PASS'); expect(v('paused', 1.0, 120)).toBe('FAIL'); });
  it('ac allows up to 8%', () => { expect(v('ac', 8.0, 120)).toBe('PASS'); expect(v('ac', 8.01, 120)).toBe('FAIL'); });
  it('battery allows up to 4%', () => { expect(v('battery', 4.0, 120)).toBe('PASS'); expect(v('battery', 4.01, 120)).toBe('FAIL'); });
  it('memory allows up to 200MB in every state', () => { expect(v('ac', 1, 200)).toBe('PASS'); expect(v('paused', 0.5, 200.1)).toBe('FAIL'); });
  it('an unknown state fails', () => { expect(v('turbo', 0, 0)).toBe('FAIL'); });
});

describe('measuring scripts', () => {
  const read = (f: string) => readFileSync(`scripts/perf/${f}`, 'utf8');
  for (const f of ['measure-mac.sh', 'measure-windows.ps1']) {
    it(`${f} always runs the one-background, one-window baseline and has no widgets option`, () => {
      const text = read(f);
      expect(text).toContain('--one-bg');
      expect(text).toContain('--widgets=one-window');
      expect(text).not.toContain('per-window');
      expect(text).not.toMatch(/widgets=<>|widgets=\{|widgets=\$/);
      expect(text).not.toMatch(/\$Widgets\b|\$widgets\b/);
    });
  }
});
