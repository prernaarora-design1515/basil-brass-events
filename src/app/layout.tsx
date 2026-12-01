import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Basil & Brass Events · RSVP Manager",
  description: "Upload a guest list and event details to manage RSVPs.",
};

// Applies the saved theme before first paint so there is no flash. Light is the default.
const THEME_SCRIPT = `try{if(localStorage.getItem("bb_theme")==="dark")document.documentElement.classList.add("dark")}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} /></head>
      <body className="bg-stone-50 text-stone-900 antialiased">{children}</body>
    </html>
  );
}
