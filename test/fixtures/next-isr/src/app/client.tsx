"use client";
import useSWR from "swr";

export function usePosts() {
  return useSWR("/posts", () => fetch("/posts", { next: { revalidate: 60 } }), {
    revalidate: true,
  });
}
