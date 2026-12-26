self.addEventListener("fetch", () => fetch("/cache", {next: {revalidate: 60}}));
