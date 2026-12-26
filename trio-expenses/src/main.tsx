import { createRoot } from "react-dom/client";
import LedgerApp from "./ledger-app";
import "./globals.css";
import "./expense-sets.css";

createRoot(document.getElementById("root")!).render(<LedgerApp />);
