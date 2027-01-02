// Reads CSV text into rows of cells. Small on purpose: commas, "quoted, cells", "" for a quote
// inside quotes, and Windows or Unix line ends. It knows nothing about orders.

// A mistake in the file as a whole. Nothing has been saved.
export class CsvProblem extends Error {}

export interface CsvRow {
	// Counted as a spreadsheet shows it: the first line of the file is row 1.
	row: number;
	cells: string[];
}

export function parseCsv(text: string): CsvRow[] {
	const rows: CsvRow[] = [];
	let cells: string[] = [];
	let cell = "";
	let quoted = false; // inside "..."
	let row = 1;

	const endCell = () => {
		cells.push(cell.trim());
		cell = "";
	};
	const endRow = () => {
		endCell();
		// An empty line is skipped, but it still has a number, so the other numbers stay right.
		if (cells.some((c) => c !== "")) rows.push({ row, cells });
		cells = [];
		row++;
	};

	// Excel puts an invisible mark (a BOM) at the start of a UTF-8 file.
	const input = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	for (let i = 0; i < input.length; i++) {
		const char = input[i]!;
		if (quoted) {
			if (char !== '"') cell += char;
			else if (input[i + 1] === '"') {
				cell += '"';
				i++;
			} else quoted = false;
		} else if (char === '"' && cell.trim() === "") {
			cell = "";
			quoted = true;
		} else if (char === ",") endCell();
		else if (char === "\n") endRow();
		else cell += char;
	}
	if (quoted) throw new CsvProblem(`A quote (") is opened in row ${row} and never closed.`);
	if (cell !== "" || cells.length > 0) endRow();
	return rows;
}
