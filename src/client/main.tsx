import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { ToastProvider } from "./components.tsx";
import { startPageData } from "./pageData.ts";
import "./styles.css";

startPageData();

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<ToastProvider>
			<App />
		</ToastProvider>
	</StrictMode>,
);
