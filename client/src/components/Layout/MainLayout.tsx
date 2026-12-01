import { ReactNode, useLayoutEffect, useRef } from "react";
import { useLocation } from "wouter";
import Sidebar from "./Sidebar";
import { CompanyHeader } from "@/components/company/CompanyHeader";
import { EnvironmentBadge } from "./EnvironmentBadge";
import { AppVersion } from "./AppVersion";
import { useCompanyInfo } from "@/hooks/use-company";
import { usePermissions } from "@/hooks/use-permissions";

interface MainLayoutProps {
  children: ReactNode;
}

/**
 * The application shell.
 *
 * The company letterhead band lives here - once - so every screen shows the same header
 * from the same query as the documents those screens print. Putting it in each page would
 * be eight copies of one letterhead, which is the drift this layout exists to prevent.
 */
function MainLayout({ children }: MainLayoutProps) {
  const { company, isLoading, isError, error } = useCompanyInfo();
  const { hasPermission } = usePermissions();
  const [location] = useLocation();
  // Query-string changes are filters on the same screen, not navigation, so only
  // the pathname should move the viewport back to the top.
  const pathname = location.split(/[?#]/, 1)[0];
  const mainRef = useRef<HTMLElement>(null);

  // Every route is a new screen, so it must start at its top. The document is the
  // scroller for long pages and `main` can scroll on its own in some layouts, so
  // reset both - otherwise navigating from a scrolled screen leaves the next one
  // looking blank until you manually scroll back up.
  useLayoutEffect(() => {
    const main = mainRef.current;
    if (main) {
      main.scrollTop = 0;
      main.scrollLeft = 0;
    }
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <div className="min-h-screen flex bg-background text-foreground">
      <Sidebar />
      <main ref={mainRef} className="flex-1 overflow-y-auto bg-background">
        <CompanyHeader
          company={company}
          isLoading={isLoading}
          loadError={isError ? error : null}
          // The band is shown to everyone, but the "complete the profile" link only leads
          // somewhere for a role that may actually open the Company Profile screen.
          editable={hasPermission("companyProfile", "read")}
          // Top-right of the only bar every screen shares: "which system am I on?" and which
          // release it is running. The version rides along so a screenshot answers both.
          trailing={
            <span className="flex items-center gap-2">
              <AppVersion className="hidden sm:inline" />
              <EnvironmentBadge />
            </span>
          }
        />
        {children}
      </main>
    </div>
  );
}

export default MainLayout;
