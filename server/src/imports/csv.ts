/** Minimal RFC 4180 reader: quoted fields, escaped quotes, CRLF/LF, BOM and `,` `;` or tab delimiters. */

export interface CsvRecord {
  /** 1-based line of the file where the record starts. */
  line: number;
  cells: string[];
}

export interface CsvTable {
  delimiter: string;
  header: string[];
  headerLine: number;
  records: CsvRecord[];
}

export class CsvFormatError extends Error {
  constructor(readonly line: number, message: string) {
    super(message);
    this.name = 'CsvFormatError';
  }
}

const DELIMITERS = [',', ';', '\t'] as const;

/** The delimiter that occurs most often outside quotes in the header line; a comma on a tie. */
const detectDelimiter = (text: string): string => {
  const counts = new Map<string, number>(DELIMITERS.map(delimiter => [delimiter, 0]));
  let quoted = false;
  let seenContent = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) {
      if (seenContent) break;
    } else if (!quoted && counts.has(char)) counts.set(char, counts.get(char)! + 1);
    if (char.trim()) seenContent = true;
  }
  let best: string = DELIMITERS[0];
  for (const delimiter of DELIMITERS) {
    if (counts.get(delimiter)! > counts.get(best)!) best = delimiter;
  }
  return best;
};

export const parseCsv = (input: string): CsvTable => {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const delimiter = detectDelimiter(text);
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let wasQuoted = false;
  let line = 1;
  let recordLine = 1;

  const endCell = () => {
    cells.push(wasQuoted ? cell : cell.trim());
    cell = '';
    wasQuoted = false;
  };
  const endRecord = () => {
    endCell();
    if (cells.some(value => value !== '')) records.push({ line: recordLine, cells });
    cells = [];
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        if (char === '\n') line += 1;
        cell += char;
      }
    } else if (char === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
      wasQuoted = true;
    } else if (char === delimiter) {
      endCell();
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      endRecord();
      line += 1;
      recordLine = line;
    } else if (!wasQuoted || char.trim() !== '') {
      if (wasQuoted) throw new CsvFormatError(line, 'Unexpected text after a closing quote.');
      cell += char;
    }
  }
  if (quoted) throw new CsvFormatError(recordLine, 'A quoted value is never closed.');
  endRecord();

  const [headerRecord, ...rest] = records;
  if (!headerRecord) throw new CsvFormatError(1, 'The file is empty. The first row must name the columns.');
  return { delimiter, header: headerRecord.cells, headerLine: headerRecord.line, records: rest };
};
