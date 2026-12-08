import { ImageResponse } from "next/og";
import OpenGraphImage from "./opengraph-image";

export const alt = "UNO Arena — Play Together. Win Together.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function TwitterImage(): ImageResponse {
  return OpenGraphImage();
}
