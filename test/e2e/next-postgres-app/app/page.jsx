export default function Page() {
  // Inlined by next build: the e2e test checks the value passed as a Compose build argument.
  // One string, so React renders a single text node the test can grep.
  const build = process.env.NEXT_PUBLIC_E2E_BUILD ?? "missing";
  return <main>{`epsylon e2e build=${build}`}</main>;
}
