import * as fs from 'fs/promises';
import * as path from 'path';
import { Decision, ParseResult, ParseError, DecisionStatus, Severity } from './types';
import { RuleParser } from './rule-parser';

export class DecisionParser {
  private readonly ruleParser = new RuleParser();

  private readonly STATUS_SYNONYMS: Record<string, DecisionStatus> = {
    active: 'active',
    enabled: 'active',
    live: 'active',
    deprecated: 'deprecated',
    obsolete: 'deprecated',
    superseded: 'superseded',
    replaced: 'superseded',
    archived: 'archived',
    inactive: 'archived',
  };

  private readonly SEVERITY_SYNONYMS: Record<string, Severity> = {
    info: 'info',
    informational: 'info',
    low: 'info',
    warning: 'warning',
    warn: 'warning',
    medium: 'warning',
    critical: 'critical',
    error: 'critical',
    high: 'critical',
    blocker: 'critical',
  };

  /**
   * Parse a decisions.md file
   */
  async parseFile(filePath: string): Promise<ParseResult> {
    const workspaceRoot = process.env.GITHUB_WORKSPACE || process.cwd();
    const resolvedPath = path.resolve(workspaceRoot, filePath);
    const relativePath = path.relative(workspaceRoot, resolvedPath);
    const isSafe =
      relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));

    if (!isSafe) {
      return {
        decisions: [],
        errors: [
          {
            line: 0,
            message: `Security: Path traversal detected - ${filePath}`,
          },
        ],
        warnings: [],
      };
    }

    try {
      const stat = await fs.stat(resolvedPath);

      if (stat.isDirectory()) {
        return this.parseDirectory(resolvedPath);
      }

      const content = await fs.readFile(resolvedPath, 'utf-8');
      return await this.parseContent(content, resolvedPath);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        decisions: [],
        errors: [
          {
            line: 0,
            message: `Failed to read file: ${message}`,
          },
        ],
        warnings: [],
      };
    }
  }

  /**
   * Recursively parse a directory for rule files
   */
  async parseDirectory(dirPath: string): Promise<ParseResult> {
    const combinedResult: ParseResult = {
      decisions: [],
      errors: [],
      warnings: [],
    };

    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);

        if (entry.isDirectory()) {
          // Skip hidden directories like .git
          if (entry.name.startsWith('.')) continue;

          const subResult = await this.parseDirectory(fullPath);
          this.mergeResults(combinedResult, subResult);
        } else if (
          entry.isFile() &&
          (entry.name.endsWith('.md') || entry.name.endsWith('.markdown'))
        ) {
          try {
            const content = await fs.readFile(fullPath, 'utf-8');
            const fileResult = await this.parseContent(content, fullPath);
            this.mergeResults(combinedResult, fileResult);
          } catch (err) {
            combinedResult.errors.push({
              line: 0,
              message: `Failed to parse ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }
    } catch (error) {
      combinedResult.errors.push({
        line: 0,
        message: `Failed to list directory ${dirPath}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    return combinedResult;
  }

  private mergeResults(target: ParseResult, source: ParseResult) {
    target.decisions.push(...source.decisions);
    target.errors.push(...source.errors);
    target.warnings.push(...source.warnings);
  }

  /**
   * Parse markdown content into decisions
   */
  async parseContent(content: string, sourceFile: string): Promise<ParseResult> {
    const decisions: Decision[] = [];
    const errors: ParseError[] = [];
    const warnings: string[] = [];

    const blocks = this.splitIntoBlocks(content);

    // No DECISION markers: try to read the file as a standalone MADR / Nygard ADR
    if (blocks.length === 0 && content.trim()) {
      const adr = this.parseAdr(content, sourceFile, warnings);
      if (adr) {
        return { decisions: [adr], errors, warnings };
      }
    }

    if (blocks.length === 0) {
      warnings.push(`Decision file is empty or contains no decisions: ${path.basename(sourceFile)}`);
    }

    for (const block of blocks) {
      try {
        const decision = await this.parseBlock(block, sourceFile, warnings);

        if (!decision.id || !decision.title) {
          errors.push({
            line: block.lineNumber,
            message: `Decision missing required fields (id or title)`,
            context: block.raw.substring(0, 100),
          });
          continue;
        }

        decisions.push(decision);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({
          line: block.lineNumber,
          message,
          context: block.raw.substring(0, 100),
        });
      }
    }

    // Deduplicate by ID — keep first occurrence, warn on subsequent duplicates
    const seenIds = new Map<string, number>(); // id -> line number of first occurrence
    const deduped: Decision[] = [];
    for (const decision of decisions) {
      const firstLine = seenIds.get(decision.id);
      if (firstLine !== undefined) {
        warnings.push(
          `Duplicate decision ID "${decision.id}" at line ${decision.lineNumber} ` +
            `(first seen at line ${firstLine} in ${sourceFile}). ` +
            `Only the first occurrence will be evaluated; the duplicate is ignored.`,
        );
      } else {
        seenIds.set(decision.id, decision.lineNumber);
        deduped.push(decision);
      }
    }

    return { decisions: deduped, errors, warnings };
  }

  /**
   * Parse a standalone ADR in MADR (YAML front matter or bullet metadata) or
   * Nygard (`## Status` section) format. The decision ID comes from the file
   * name (e.g. `0001-use-postgres.md` -> `ADR-0001`).
   * Returns null if the file does not look like an ADR.
   */
  private parseAdr(content: string, sourceFile: string, warnings: string[]): Decision | null {
    const text = content.replace(/\r\n/g, '\n');
    const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
    const body = fm ? text.substring(fm[0].length) : text;
    const meta: Record<string, string> = {};
    const fmFiles: string[] = [];
    if (fm) {
      let inFiles = false;
      for (const line of fm[1].split('\n')) {
        const item = line.match(/^\s+-\s*["']?([^"']+?)["']?\s*$/);
        if (inFiles && item) {
          fmFiles.push(item[1]);
          continue;
        }
        const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
        inFiles = false;
        if (kv) {
          const key = kv[1].toLowerCase();
          if (key === 'files') inFiles = true;
          else meta[key] = kv[2].replace(/^["']|["']$/g, '').trim();
        }
      }
    }

    const h1 = body.match(/^#\s+(.+)$/m);
    if (!h1) return null;

    const sectionText = (name: string): string => {
      const m = body.match(new RegExp(`^##\\s+${name}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`, 'im'));
      return m ? m[1].trim() : '';
    };
    const bullet = (name: string): string => {
      const m = body.match(new RegExp(`^\\s*[*-]\\s*${name}:\\s*(.+)$`, 'im'));
      return m ? m[1].trim() : '';
    };

    const hasAdrSignal =
      !!meta.status || !!bullet('Status') || !!sectionText('Status') || fmFiles.length > 0;
    if (!hasAdrSignal) return null;

    const statusRaw =
      meta.status || bullet('Status') || sectionText('Status').split('\n')[0] || 'active';
    const status = statusRaw.toLowerCase().startsWith('superseded')
      ? 'superseded'
      : statusRaw.toLowerCase().startsWith('deprecated')
        ? 'deprecated'
        : this.normalizeStatus(statusRaw.replace(/\*/g, ''));
    const dateRaw = meta.date || bullet('Date') || '';
    const date = /^\d{4}-\d{2}-\d{2}/.test(dateRaw)
      ? dateRaw.substring(0, 10)
      : new Date().toISOString().split('T')[0];

    const base = path.basename(sourceFile).replace(/\.(md|markdown)$/i, '');
    const num = base.match(/^(?:adr[-_]?)?(\d+)/i);
    const id = num ? `ADR-${num[1]}` : `ADR-${base.replace(/[^A-Za-z0-9]+/g, '-').toUpperCase()}`;

    const title = h1[1].replace(/^(?:ADR[-\s]*)?\d+[.:)\s-]+\s*/i, '').trim() || h1[1].trim();
    const files = fmFiles.length > 0 ? fmFiles : this.extractFilesList(body);
    if (files.length === 0) {
      warnings.push(
        `${id}: ADR ${path.basename(sourceFile)} has no "Files" patterns, so it will not match any changed file. ` +
          `Add a \`files:\` list to the front matter or a **Files**: list in the body.`,
      );
    }

    return {
      id,
      title,
      date,
      status,
      severity: this.normalizeSeverity(meta.severity || bullet('Severity') || 'info'),
      schemaVersion: 1,
      files,
      context: sectionText('Context') || sectionText('Context and Problem Statement'),
      sourceFile,
      lineNumber: 1,
    };
  }

  /**
   * Split content into decision blocks
   */
  private splitIntoBlocks(content: string): DecisionBlock[] {
    if (!content.trim()) {
      return [];
    }

    const blocks: DecisionBlock[] = [];
    const markerPattern = /<!--\s*DECISION-(?:[A-Z0-9]+-)*[A-Z0-9]+\s*-->/gi;

    let match;
    const markers: number[] = [];

    while ((match = markerPattern.exec(content)) !== null) {
      markers.push(match.index);
    }

    // Split at markers
    for (let i = 0; i < markers.length; i++) {
      const start = markers[i];
      const end = markers[i + 1] || content.length;
      const blockContent = content.substring(start, end);

      blocks.push({
        raw: blockContent,
        lineNumber: this.computeLineStart(content, start),
      });
    }

    return blocks;
  }

  /**
   * Compute the line number where a block starts
   */
  private computeLineStart(fullContent: string, startIndex: number): number {
    const before = fullContent.substring(0, startIndex);
    return before.split(/\r?\n/).length;
  }

  /**
   * Parse a single decision block
   */
  private async parseBlock(
    block: DecisionBlock,
    sourceFile: string,
    warnings: string[],
  ): Promise<Decision> {
    const content = block.raw;

    const idMatch = content.match(/<!--\s*(DECISION-(?:[A-Z0-9]+-)*[A-Z0-9]+)\s*-->/i);
    const id = idMatch ? idMatch[1].toUpperCase() : '';

    const titleMatch = content.match(/^##\s*Decision:\s*(.+)$/im);
    const title = titleMatch ? titleMatch[1].trim() : '';

    const statusRaw = this.extractField(content, 'Status', 'active');
    const date = this.extractField(content, 'Date', new Date().toISOString().split('T')[0]);
    const severityRaw = this.extractField(content, 'Severity', 'info');

    this.validateDate(date, id, warnings);

    const files = this.extractFilesList(content);

    // Warn when every Files pattern is an exclusion — the decision would match
    // no files at all without at least one include pattern.
    if (files.length > 0 && files.every((f) => f.startsWith('!'))) {
      warnings.push(
        `${id}: All "Files" patterns are exclusions (start with "!"). ` +
          `The decision will match every file except those excluded. ` +
          `Add at least one include pattern (e.g. "**") if that is intentional.`,
      );
    }

    const ruleResult = await this.ruleParser.extractRules(content, sourceFile);

    if (ruleResult.error) {
      throw new Error(`${id}: ${ruleResult.error}`);
    }

    const contextMatch = content.match(/###\s*Context\s*\n([\s\S]+?)(?=\n---+|\n<!--|$)/);
    const context = contextMatch ? contextMatch[1].trim() : '';

    return {
      id,
      title,
      date,
      status: this.normalizeStatus(statusRaw),
      severity: this.normalizeSeverity(severityRaw),
      schemaVersion: 1,
      files,
      rules: ruleResult.rules ?? undefined,
      context,
      sourceFile,
      lineNumber: block.lineNumber,
    };
  }

  /**
   * Extract a metadata field like "**Status**: Active"
   */
  private extractField(content: string, fieldName: string, defaultValue: string): string {
    const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^\\*\\*${escaped}\\*\\*:\\s*(.+)$`, 'im');
    const match = content.match(regex);
    return match ? match[1].trim() : defaultValue;
  }

  /**
   * Extract list of file patterns
   */
  private extractFilesList(content: string): string[] {
    const files: string[] = [];

    const filesMatch = content.match(/\*\*Files\*\*:\s*\n/);
    if (!filesMatch || filesMatch.index === undefined) {
      return files;
    }

    const startPos = filesMatch.index + filesMatch[0].length;
    const remainingContent = content.substring(startPos);
    const lines = remainingContent.split('\n');
    for (const line of lines) {
      const withBackticks = line.match(/^\s*[-*]\s*`([^`]+)`\s*$/);
      const withoutBackticks = line.match(/^\s*[-*]\s+([^\s`]+)\s*$/);

      if (withBackticks) {
        files.push(withBackticks[1].trim());
      } else if (withoutBackticks) {
        files.push(withoutBackticks[1].trim());
      } else if (line.trim() !== '') {
        break;
      }
    }

    return files;
  }

  /**
   * Validate date format and provide warnings
   */
  private validateDate(dateString: string, decisionId: string, warnings: string[]): void {
    if (!dateString) return;

    const isoRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (!isoRegex.test(dateString)) {
      warnings.push(`Decision ${decisionId}: Invalid date format '${dateString}' - use YYYY-MM-DD`);
      return;
    }

    const parsed = new Date(dateString + 'T00:00:00Z');

    if (isNaN(parsed.getTime())) {
      warnings.push(`Decision ${decisionId}: Invalid date format '${dateString}' - use YYYY-MM-DD`);
      return;
    }

    const [year, month, day] = dateString.split('-').map(Number);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() + 1 !== month ||
      parsed.getUTCDate() !== day
    ) {
      warnings.push(`Decision ${decisionId}: Invalid date '${dateString}' (day doesn't exist)`);
      return;
    }

    const now = new Date();
    const tenYearsAgo = new Date(now.getFullYear() - 10, 0, 1);

    if (parsed > now) {
      warnings.push(`Decision ${decisionId}: Date is in the future - is this correct?`);
    } else if (parsed < tenYearsAgo) {
      warnings.push(`Decision ${decisionId}: Date is >10 years old - consider archiving`);
    }
  }

  /**
   * Normalize status using synonyms
   */
  private normalizeStatus(status: string): DecisionStatus {
    const normalized = status.toLowerCase().trim();
    return this.STATUS_SYNONYMS[normalized] || 'active';
  }

  /**
   * Normalize severity using synonyms
   */
  private normalizeSeverity(severity: string): Severity {
    const normalized = severity.toLowerCase().trim();
    return this.SEVERITY_SYNONYMS[normalized] || 'info';
  }
}

interface DecisionBlock {
  raw: string;
  lineNumber: number;
}
