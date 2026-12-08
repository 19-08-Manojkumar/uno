import type { Metadata, Viewport } from "next";
import { buildSiteMetadata, buildSiteViewport, buildStructuredDataJsonLd } from "../lib/site-seo";
import "./globals.css";
import "./game.css";

export const metadata: Metadata = buildSiteMetadata();
export const viewport: Viewport = buildSiteViewport();

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const jsonLd = buildStructuredDataJsonLd();
  return (
    <html lang="en">
      <body>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLd }}
        />
        {children}
      </body>
    </html>
  );
}
