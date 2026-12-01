import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, Outlet, useLoaderData, useLocation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { requireAdminSession, isLocalPreviewMode } from "../security/auth-helper.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await requireAdminSession(request);

  // eslint-disable-next-line no-undef
  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    isLocalPreview: isLocalPreviewMode(),
  };
};

export default function App() {
  const { apiKey, isLocalPreview } = useLoaderData<typeof loader>();
  const location = useLocation();

  if (isLocalPreview) {
    const isOverviewActive = location.pathname === "/app" || location.pathname === "/app/";
    const isAutomationActive = location.pathname.startsWith("/app/automation");
    const isBillingActive = location.pathname.startsWith("/app/billing");

    return (
      <div style={{ minHeight: "100vh", backgroundColor: "#f1f2f4" }}>
        <script src="https://cdn.shopify.com/shopifycloud/polaris.js" />
        <header
          style={{
            background: "#ffffff",
            borderBottom: "1px solid #e3e3e3",
            position: "sticky",
            top: 0,
            zIndex: 100,
          }}
        >
          <div
            style={{
              maxWidth: "1060px",
              margin: "0 auto",
              padding: "10px 20px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "20px" }}>
              <span
                style={{
                  fontWeight: 700,
                  fontSize: "15px",
                  color: "#1a1a1a",
                  letterSpacing: "-0.2px",
                }}
              >
                COD Verify
              </span>
              <nav style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <Link
                  to="/app"
                  style={{
                    textDecoration: "none",
                    fontSize: "13px",
                    fontWeight: isOverviewActive ? 600 : 500,
                    color: isOverviewActive ? "#1a1a1a" : "#4a4a4a",
                    backgroundColor: isOverviewActive ? "#ebebeb" : "transparent",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    transition: "all 0.15s ease",
                  }}
                >
                  Overview
                </Link>
                <Link
                  to="/app/automation"
                  style={{
                    textDecoration: "none",
                    fontSize: "13px",
                    fontWeight: isAutomationActive ? 600 : 500,
                    color: isAutomationActive ? "#1a1a1a" : "#4a4a4a",
                    backgroundColor: isAutomationActive ? "#ebebeb" : "transparent",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    transition: "all 0.15s ease",
                  }}
                >
                  Automation
                </Link>
                <Link
                  to="/app/billing"
                  style={{
                    textDecoration: "none",
                    fontSize: "13px",
                    fontWeight: isBillingActive ? 600 : 500,
                    color: isBillingActive ? "#1a1a1a" : "#4a4a4a",
                    backgroundColor: isBillingActive ? "#ebebeb" : "transparent",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    transition: "all 0.15s ease",
                  }}
                >
                  Billing & Limits
                </Link>
              </nav>
            </div>
            <div>
              <span
                style={{
                  fontSize: "12px",
                  color: "#616161",
                  backgroundColor: "#f4f4f4",
                  padding: "4px 10px",
                  borderRadius: "12px",
                  border: "1px solid #e3e3e3",
                  fontWeight: 500,
                }}
              >
                Local Preview
              </span>
            </div>
          </div>
        </header>
        <main style={{ maxWidth: "1060px", margin: "0 auto", padding: "16px 20px 48px" }}>
          <Outlet />
        </main>
      </div>
    );
  }

  return (
    <AppProvider apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Overview</s-link>
        <s-link href="/app/automation">Automation</s-link>
        <s-link href="/app/billing">Billing & Limits</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
