import type { Metadata } from "next";
import "@fontsource-variable/noto-sans-thai";
import "./globals.css";
import "@/components/widget-settings.css";
import {MobileInstall} from '@/components/mobile-install';
export const metadata: Metadata = { title: "RRS Connect — AI Chat & CRM", description: "พื้นที่ทำงานทีมขายรุ่งเรืองดั๊มพ์ เชื่อมบทสนทนากับโอกาสขาย",manifest:'/manifest.webmanifest' };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="th"><head><link rel="stylesheet" href="/ui-fonts/fonts.css"/><link rel="stylesheet" href="/rrs-desk-36.css"/><script defer src="/rrs-desk-36.js"/></head><body>{children}<MobileInstall/></body></html>; }
