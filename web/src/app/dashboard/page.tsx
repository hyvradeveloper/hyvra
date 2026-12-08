import { Dashboard } from "@/views/dashboard";

export const metadata = {
  title: "Dashboard",
  description: "Explore the Hyvra Neobank account, card and rewards.",
  robots: { index: false, follow: true },
};

export default function DashboardPage() {
  return <Dashboard />;
}

