import { DecisionParser } from '../../src/core/parser';

describe('standalone ADR formats', () => {
  const parser = new DecisionParser();

  it('parses MADR with YAML front matter', async () => {
    const md = `---
status: accepted
date: 2024-03-01
files:
  - "src/db/**"
---
# Use PostgreSQL

## Context and Problem Statement

We need a database.
`;
    const r = await parser.parseContent(md, '/repo/docs/decisions/0001-use-postgres.md');
    expect(r.decisions).toHaveLength(1);
    expect(r.decisions[0]).toMatchObject({
      id: 'ADR-0001',
      title: 'Use PostgreSQL',
      date: '2024-03-01',
      files: ['src/db/**'],
    });
    expect(r.decisions[0].context).toContain('We need a database');
  });

  it('parses Nygard format and warns when no Files are given', async () => {
    const md = `# 3. Use Kafka

## Status

Superseded by ADR-0007

## Context

Events.
`;
    const r = await parser.parseContent(md, '/repo/doc/adr/0003-use-kafka.md');
    expect(r.decisions[0]).toMatchObject({ id: 'ADR-0003', title: 'Use Kafka', status: 'superseded' });
    expect(r.warnings.some((w) => w.includes('no "Files"'))).toBe(true);
  });
});
