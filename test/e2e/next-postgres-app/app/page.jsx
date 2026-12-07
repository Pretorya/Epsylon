export default function Page() {
  // Inlined by next build: the e2e test checks the value passed as a Compose build argument.
  return <main>epsylon e2e build={process.env.NEXT_PUBLIC_E2E_BUILD ?? "missing"}</main>;
}
