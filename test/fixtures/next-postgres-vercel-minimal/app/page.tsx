export default function Page() {
  const databaseUrl = process.env.DATABASE_URL;
  return <main>{databaseUrl === undefined ? "missing" : "configured"}</main>;
}
