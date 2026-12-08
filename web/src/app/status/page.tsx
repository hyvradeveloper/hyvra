import { StatusView } from "@/views/status";

export const metadata = {
  title: "Status",
  description: "Card program state, float balances, the last reward run and the caps in force.",
};
export default function StatusPage() { return <StatusView />; }
