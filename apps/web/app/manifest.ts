import type { MetadataRoute } from "next";

/** Lets Settle be added to a home screen, which an iPhone needs before it shows notifications. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Settle",
    short_name: "Settle",
    start_url: "/home",
    display: "standalone",
    // Paper: the page's ground in the light theme (packages/ui tokens.css).
    background_color: "#E3E1DC",
    theme_color: "#E3E1DC",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
