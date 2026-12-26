import { mutate } from "swr";

export const getStaticProps = async () => {
  const update = () => ({ revalidate: true });
  return { props: { update: update() } };
};

export default function Profile() {
  return <button onClick={() => mutate("profile", null, { revalidate: true })}>Refresh</button>;
}
