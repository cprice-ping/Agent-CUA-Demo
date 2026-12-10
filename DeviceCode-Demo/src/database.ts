import pg from "pg";

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? "postgresql://fernandobarcelo@127.0.0.1:5432/ferndb",
});

export type DatabaseResult = {
  title: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
};

const promptQueries: Array<{
  matches: RegExp;
  title: string;
  query: string;
}> = [
  { matches: /customer|client/i, title: "Customers", query: "SELECT id, name, email, created_at FROM customers ORDER BY id" },
  { matches: /product|inventory|stock/i, title: "Products", query: "SELECT id, name, price, stock FROM products ORDER BY id" },
  { matches: /order|purchase|sale/i, title: "Orders", query: "SELECT o.id, c.name AS customer, p.name AS product, o.quantity, o.ordered_at FROM orders o JOIN customers c ON c.id = o.customer_id JOIN products p ON p.id = o.product_id ORDER BY o.id" },
];

export async function runDatabasePrompt(prompt: string): Promise<DatabaseResult> {
  const normalizedPrompt = prompt.trim();
  if (!normalizedPrompt) throw new Error("Enter a database prompt");
  const match = promptQueries.find((entry) => entry.matches.test(normalizedPrompt));
  if (!match) {
    throw new Error("Try: show customers, list products, or show orders");
  }

  const result = await pool.query(match.query);
  return {
    title: match.title,
    columns: result.fields.map((field) => field.name),
    rows: result.rows,
  };
}

export async function createCustomer(name: string, email: string): Promise<string> {
  if (!name.trim() || !email.trim()) throw new Error("Customer name and email are required");
  const result = await pool.query("INSERT INTO customers (name, email) VALUES ($1, $2) RETURNING id", [name.trim(), email.trim()]);
  return `Created customer #${result.rows[0].id}`;
}

export async function createProduct(name: string, price: number, stock: number): Promise<string> {
  if (!name.trim() || !Number.isFinite(price) || price < 0 || !Number.isInteger(stock) || stock < 0) {
    throw new Error("Product name, a non-negative price, and a whole-number stock value are required");
  }
  const result = await pool.query("INSERT INTO products (name, price, stock) VALUES ($1, $2, $3) RETURNING id", [name.trim(), price, stock]);
  return `Created product #${result.rows[0].id}`;
}

export async function deleteRecord(table: string, id: number): Promise<string> {
  if (!Number.isInteger(id) || id < 1) throw new Error("A valid positive row ID is required");
  if (table === "customers") {
    await pool.query("DELETE FROM customers WHERE id = $1", [id]);
  } else if (table === "products") {
    await pool.query("DELETE FROM products WHERE id = $1", [id]);
  } else if (table === "orders") {
    await pool.query("DELETE FROM orders WHERE id = $1", [id]);
  } else {
    throw new Error("Choose customers, products, or orders");
  }
  return `Deleted ${table.slice(0, -1)} #${id}`;
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
