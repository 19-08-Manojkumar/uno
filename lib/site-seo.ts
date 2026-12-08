import type { Metadata, Viewport } from "next";

export const SITE_NAME = "UNO Arena";
export const SITE_TITLE = "UNO Arena — Play Together. Win Together.";
export const SITE_DESCRIPTION =
  "Play fast multiplayer UNO online with 2 to 25 players in private rooms. Customize house rules, share live emojis and reactions, talk in voice chat, and win together — free in your browser.";
export const DEFAULT_SITE_URL = "https://uno-forge.vercel.app";

export function normalizeSiteUrl(rawUrl?: string | null): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return DEFAULT_SITE_URL;
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withProtocol.replace(/\/+$/, "");
}

export function getSiteUrl(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeSiteUrl(
    env.NEXT_PUBLIC_SITE_URL ||
      env.VERCEL_PROJECT_PRODUCTION_URL ||
      env.VERCEL_URL ||
      DEFAULT_SITE_URL,
  );
}

export function buildSiteMetadata(env: NodeJS.ProcessEnv = process.env): Metadata {
  const siteUrl = getSiteUrl(env);
  return {
    metadataBase: new URL(siteUrl),
    title: {
      default: SITE_TITLE,
      template: `%s | ${SITE_NAME}`,
    },
    description: SITE_DESCRIPTION,
    applicationName: SITE_NAME,
    keywords: [
      "UNO online",
      "UNO Arena",
      "multiplayer UNO",
      "play UNO with friends",
      "private UNO room",
      "25 player UNO",
      "UNO Mercy rules",
      "online card game",
    ],
    authors: [{ name: SITE_NAME }],
    creator: SITE_NAME,
    publisher: SITE_NAME,
    category: "games",
    alternates: {
      canonical: "/",
    },
    robots: {
      index: true,
      follow: true,
      googleBot: {
        index: true,
        follow: true,
        "max-video-preview": -1,
        "max-image-preview": "large",
        "max-snippet": -1,
      },
    },
    openGraph: {
      type: "website",
      locale: "en_US",
      url: siteUrl,
      siteName: SITE_NAME,
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
    },
    twitter: {
      card: "summary_large_image",
      title: SITE_TITLE,
      description: SITE_DESCRIPTION,
    },
    formatDetection: {
      email: false,
      address: false,
      telephone: false,
    },
  };
}

export function buildSiteViewport(): Viewport {
  return {
    width: "device-width",
    initialScale: 1,
    viewportFit: "cover",
    colorScheme: "dark",
    themeColor: "#111424",
  };
}

export function buildStructuredDataJsonLd(env: NodeJS.ProcessEnv = process.env): string {
  const siteUrl = getSiteUrl(env);
  const schema = {
    "@context": "https://schema.org",
    "@type": "VideoGame",
    name: SITE_NAME,
    url: siteUrl,
    description: SITE_DESCRIPTION,
    applicationCategory: "Game",
    genre: ["Card Game", "Multiplayer", "Party Game"],
    operatingSystem: "Web Browser",
    playMode: "MultiPlayer",
    numberOfPlayers: {
      "@type": "QuantitativeValue",
      minValue: 2,
      maxValue: 25,
    },
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };
  return JSON.stringify(schema).replace(/</g, "\\u003c");
}
