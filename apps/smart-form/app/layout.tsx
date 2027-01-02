import React from 'react';
import type { Metadata } from 'next';
import { Barlow, Barlow_Condensed, DM_Mono } from 'next/font/google';
import { Providers } from '@/components/Providers';
import { Toaster } from '@/components/toaster';
import './globals.css';

const barlow = Barlow({
  subsets: ['latin'],
  weight: ['300', '400', '500', '600'],
  variable: '--font-barlow',
  display: 'swap',
});

const barlowCondensed = Barlow_Condensed({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-barlow-condensed',
  display: 'swap',
});

const dmMono = DM_Mono({
  subsets: ['latin'],
  weight: ['300', '400', '500'],
  variable: '--font-dm-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'Unit Talk — Submit Pick',
  description: 'Premium sports betting pick submission',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${barlow.variable} ${barlowCondensed.variable} ${dmMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* The first thing the form does is ask the API for games: have the connection open by then. */}
        {process.env.NEXT_PUBLIC_API_BASE_URL && <link rel="preconnect" href={process.env.NEXT_PUBLIC_API_BASE_URL} crossOrigin="anonymous" />}
      </head>
      <body className="min-h-screen bg-background text-foreground antialiased">
        <Providers>
          {children}
          <Toaster />
        </Providers>
      </body>
    </html>
  );
}
