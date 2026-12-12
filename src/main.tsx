import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./index.css";
import { installBrowserKeyGuard } from "./lib/browserKeys";
import { installZoom } from "./lib/zoom";
import { startPinsSync } from "./store/pins.store";
import { usePrefsStore } from "./store/prefs.store";

// apply the saved zoom level and bind Ctrl +/-/0 and Ctrl + wheel, before the
// app renders
installZoom();
// Settings -> Appearance -> Font: index.css swaps --font-ui on data-font
const applyFont = () => { document.documentElement.dataset.font = usePrefsStore.getState().uiFont; };
applyFont();
usePrefsStore.subscribe(applyFont);
installBrowserKeyGuard();
// pins on screen follow the account shown, from the backend's copy
startPinsSync();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 5 * 60_000,
      gcTime: 30 * 60_000,
      refetchOnWindowFocus: false,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </QueryClientProvider>
  </React.StrictMode>,
);
