// The screen for get_sales_summary: revenue as bars. Months run left to right as columns;
// products and customers are lying bars, so long names fit. No chart library: a bar is a <div>.
import { useState } from "react";
import { type SalesSummary, salesSummarySchema } from "../../src/widget-data.ts";
import { describeFilters, money, mount, useToolResult } from "../shared/host.tsx";
import "./sales-chart.css";

type Row = SalesSummary["rows"][number];

const TITLES = { month: "Sales by month", product: "Sales by product", customer: "Sales by customer" };

const monthName = (month: string, year: "numeric" | undefined) =>
	new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year, timeZone: "UTC" });

const short = (amount: number) => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(amount);

const detail = (row: Row, name: string, currency: string) =>
	`${name}: ${money(row.revenue, currency)}, ${row.units.toLocaleString("en")} units, ${row.orders.toLocaleString("en")} orders`;

// The server sends the newest month first and skips months without sales. A chart that left them
// out would hide the gap, so they are put back as zero.
function everyMonth(rows: Row[]): Row[] {
	const byMonth = new Map(rows.map((row) => [row.name, row]));
	const names = [...byMonth.keys()].sort();
	const all: Row[] = [];
	const last = names.at(-1)!;
	// The limit only guards against one order with a wildly wrong date.
	for (let month = names[0]!; month <= last && all.length < 120; ) {
		all.push(byMonth.get(month) ?? { name: month, orders: 0, units: 0, revenue: 0 });
		const [year, number] = month.split("-").map(Number) as [number, number];
		month = number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, "0")}`;
	}
	return all.at(-1)!.name === last ? all : [...rows].reverse();
}

// The top of the scale: a round number at or above the largest bar.
function roundUp(value: number): number {
	const size = 10 ** Math.floor(Math.log10(value));
	return [1, 2, 4, 5, 8, 10].map((step) => step * size).find((step) => step >= value)!;
}

function Columns({ rows, currency }: { rows: Row[]; currency: string }) {
	const [shown, setShown] = useState<string>();
	const top = roundUp(Math.max(...rows.map((row) => row.revenue), 1));
	const picked = rows.find((row) => row.name === shown) ?? rows.at(-1)!;
	return (
		<>
			<p className="muted">{detail(picked, monthName(picked.name, "numeric"), currency)}</p>
			<div className="scroll">
				<div className="plot">
					{[1, 0.5, 0].map((part) => (
						<div key={part} className="grid" style={{ bottom: `${part * 100}%` }}><span>{short(top * part)}</span></div>
					))}
					{rows.map((row) => (
						<div key={row.name} className="slot" data-picked={row === picked} onPointerEnter={() => setShown(row.name)} onPointerDown={() => setShown(row.name)}>
							<div className="column" style={{ height: `${(Math.max(row.revenue, 0) / top) * 100}%` }} />
							<span className="month">{monthName(row.name, undefined)}{row.name.endsWith("-01") && <><br />{row.name.slice(0, 4)}</>}</span>
						</div>
					))}
				</div>
			</div>
		</>
	);
}

function Bars({ rows, currency }: { rows: Row[]; currency: string }) {
	const top = Math.max(...rows.map((row) => row.revenue), 1);
	return (
		<ul className="bars">
			{rows.map((row, i) => (
				// Two customers can share a name, so the name alone is no key.
				<li key={`${i} ${row.name}`} title={detail(row, row.name, currency)}>
					<div className="bar"><span>{row.name}</span><span className="number">{money(row.revenue, currency)}</span></div>
					<div className="lying" style={{ width: `${(Math.max(row.revenue, 0) / top) * 100}%` }} />
				</li>
			))}
		</ul>
	);
}

function Table({ rows, summary }: { rows: Row[]; summary: SalesSummary }) {
	const cells = (row: Omit<Row, "name">) => (
		<>
			<td className="number">{money(row.revenue, summary.currency)}</td>
			<td className="number">{row.units.toLocaleString("en")}</td>
			<td className="number">{row.orders.toLocaleString("en")}</td>
		</>
	);
	return (
		<div className="scroll" role="region" aria-labelledby="title" tabIndex={0}>
			<table aria-labelledby="title">
				<thead>
					<tr>
						<th scope="col">{summary.group_by === "month" ? "Month" : summary.group_by === "product" ? "Product" : "Customer"}</th>
						<th scope="col" className="number">Revenue</th>
						<th scope="col" className="number">Units</th>
						<th scope="col" className="number">Orders</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((row, i) => (
						<tr key={`${i} ${row.name}`}>
							<th scope="row">{summary.group_by === "month" ? monthName(row.name, "numeric") : row.name}</th>
							{cells(row)}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function SalesChart() {
	const [asTable, setAsTable] = useState(false);
	const host = useToolResult("Stockroom sales chart", salesSummarySchema);

	if (host.status === "waiting") return <main><p role="status" className="muted">Loading sales…</p></main>;
	if (host.status === "failed") return <main><p role="alert" className="problem">{host.message}</p></main>;

	const summary = host.data;
	const title = TITLES[summary.group_by];
	const about = describeFilters(summary.filters, "All dates");
	if (summary.rows.length === 0) {
		return (
			<main>
				<h1>{title}</h1>
				<p className="muted">{about}</p>
				<p className="empty">No sales match. Try a wider date range or a shorter part of the name.</p>
			</main>
		);
	}

	const byMonth = summary.group_by === "month";
	const rows = byMonth ? everyMonth(summary.rows) : summary.rows;
	const { total, currency, groups_not_shown: hidden } = summary;
	return (
		<main>
			<div className="bar">
				<h1 id="title">{title}</h1>
				<button type="button" onClick={() => setAsTable(!asTable)}>{asTable ? "Show as chart" : "Show as table"}</button>
			</div>
			<p className="muted">{about}</p>
			<p className="total">{money(total.revenue, currency)}</p>
			<p className="muted">Total revenue, {total.units.toLocaleString("en")} units, {total.orders.toLocaleString("en")} orders</p>
			{asTable ? <Table rows={rows} summary={summary} /> : byMonth ? <Columns rows={rows} currency={currency} /> : <Bars rows={rows} currency={currency} />}
			{hidden > 0 && (
				<p className="muted">
					{hidden} {byMonth ? "earlier month" : `more ${summary.group_by}`}{hidden > 1 && "s"} not shown, but counted in the total.
				</p>
			)}
		</main>
	);
}

mount(<SalesChart />);
