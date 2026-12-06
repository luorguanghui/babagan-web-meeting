import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';

import './tokens.css';
import './styles.css';
import { App } from './app.js';
import { initializeNativeCaptureConnection } from './meeting/native-capture.js';
import { initializeClientHost } from './client/client-host.js';

try { initializeNativeCaptureConnection(); } catch { /* Ordinary meetings remain usable when tab storage is blocked. */ }
try { initializeClientHost(); } catch { /* An absent native bridge must not prevent browser meetings. */ }
createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>);
