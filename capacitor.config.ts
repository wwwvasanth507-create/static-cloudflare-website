import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'in.vkshop.app',
  appName: 'VKSHOP',
  webDir: 'dist/client',
  server: {
    androidScheme: 'https',
    allowNavigation: [
      '*.workers.dev',
      'static-cloudflare-website.www-vasanth507.workers.dev',
      'vkshop-edge-2.vkshop.workers.dev',
      'checkout.razorpay.com',
      'sdk.cashfree.com',
    ],
  },
  android: {
    backgroundColor: '#090d16',
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
};

export default config;
