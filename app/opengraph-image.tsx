import { ImageResponse } from "next/og";
import { SITE_NAME } from "../lib/site-seo";

export const alt = "UNO Arena — Play Together. Win Together.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "56px 68px",
          background: "linear-gradient(135deg, #111424 0%, #191f3b 55%, #101424 100%)",
          color: "#ffffff",
          fontFamily: "sans-serif",
          position: "relative",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "12px",
            fontSize: "20px",
            fontWeight: 700,
            letterSpacing: "0.14em",
            color: "#d7f76a",
          }}
        >
          <span
            style={{
              width: "12px",
              height: "12px",
              borderRadius: "999px",
              background: "#4ee29b",
              display: "flex",
            }}
          />
          <span>{SITE_NAME.toUpperCase()} · PRIVATE REALTIME TABLES</span>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "44px",
          }}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "20px",
              maxWidth: "700px",
            }}
          >
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                fontSize: "74px",
                fontWeight: 900,
                lineHeight: 0.96,
                letterSpacing: "-0.04em",
              }}
            >
              <span>Play together.</span>
              <span style={{ color: "#d7f76a" }}>Win together.</span>
            </div>
            <div
              style={{
                fontSize: "26px",
                lineHeight: 1.4,
                color: "#b9c0d8",
                display: "flex",
              }}
            >
              2 to 25 players in live rooms with Wild mayhem, instant turns, emojis, stickers &amp; voice chat.
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: "290px",
              height: "320px",
              borderRadius: "28px",
              background: "rgba(255,255,255,0.04)",
              border: "2px solid rgba(215, 247, 106, 0.35)",
              position: "relative",
            }}
          >
            <div
              style={{
                width: "160px",
                height: "235px",
                borderRadius: "22px",
                background: "linear-gradient(155deg, #212642, #101426)",
                border: "5px solid #ffffff",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "16px",
                transform: "rotate(-6deg)",
              }}
            >
              <div style={{ alignSelf: "flex-start", fontSize: "22px", fontWeight: 900, display: "flex" }}>+4</div>
              <div
                style={{
                  width: "84px",
                  height: "112px",
                  borderRadius: "999px",
                  border: "4px solid #ffffff",
                  display: "flex",
                  flexWrap: "wrap",
                  overflow: "hidden",
                }}
              >
                <div style={{ width: "50%", height: "50%", background: "#ff3b52", display: "flex" }} />
                <div style={{ width: "50%", height: "50%", background: "#2f8dff", display: "flex" }} />
                <div style={{ width: "50%", height: "50%", background: "#ffd028", display: "flex" }} />
                <div style={{ width: "50%", height: "50%", background: "#28d17c", display: "flex" }} />
              </div>
              <div style={{ alignSelf: "flex-end", fontSize: "22px", fontWeight: 900, display: "flex" }}>WILD</div>
            </div>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "24px",
            fontSize: "19px",
            color: "#8e96b2",
            fontWeight: 600,
          }}
        >
          <span>2–25 PLAYERS</span>
          <span>•</span>
          <span>NO SIGNUP REQUIRED</span>
          <span>•</span>
          <span>LIVE REACTIONS &amp; VOICE</span>
        </div>
      </div>
    ),
    size,
  );
}
