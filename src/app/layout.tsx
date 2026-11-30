import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Basil & Brass Events · RSVP Manager",
  description: "Upload a guest list and event details to manage RSVPs.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-stone-50 text-stone-900 antialiased">{children}</body>
    </html>
  );
}
