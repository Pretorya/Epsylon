export const feed = () => fetch("/feed", { next: { revalidate: 300 } });
