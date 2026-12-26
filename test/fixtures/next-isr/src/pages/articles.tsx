export async function getStaticProps() {
  return { props: { articles: [] }, revalidate: 30 };
}
export default function Articles() { return null; }
