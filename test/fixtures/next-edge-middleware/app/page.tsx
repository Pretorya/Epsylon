import Image from "next/image";

export const revalidate = 60;

export default function Page() {
  return <Image src="/hero.png" alt="Hero" width={120} height={80} />;
}
