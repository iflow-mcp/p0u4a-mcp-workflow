/**
 * Order Processing Pipeline
 *
 * An MCP workflow that processes an e-commerce order
 * through three sequential steps:
 *
 *   1. validate_order    — checks inventory and computes pricing
 *   2. process_payment   — charges the customer (branches on decline)
 *   3. create_shipment   — books a carrier and returns a tracking number
 */

import {
  McpActivityTool,
  McpWorkflow,
  WorkflowSessionManager,
} from "@iflow-mcp/p0u4a-mcp-workflow";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const INVENTORY: Record<
  string,
  { name: string; stock: number; price: number }
> = {
  "SKU-001": { name: "Wireless Headphones", stock: 14, price: 79.99 },
  "SKU-002": { name: "USB-C Hub", stock: 3, price: 34.99 },
  "SKU-003": { name: "Mechanical Keyboard", stock: 0, price: 129.99 },
};

const CARRIERS = ["FedEx", "UPS", "USPS"] as const;

function randomCarrier() {
  return CARRIERS[Math.floor(Math.random() * CARRIERS.length)];
}

function randomTrackingNumber() {
  return `TRK-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
}

// ---------------------------------------------------------------------------
// Step 1 — validate_order
//
// Checks that every requested SKU is in stock and computes line-item pricing.
// Output is fully typed and flows into step 2's inputMapper as `data`.
// ---------------------------------------------------------------------------

const validateOrder = new McpActivityTool(
  "validate_order",
  "Validates item availability and computes order totals",
  {
    inputSchema: {
      orderId: z.string(),
      customerId: z.string(),
      items: z.array(
        z.object({ sku: z.string(), quantity: z.number().int().positive() })
      ),
      paymentToken: z.string(),
      shippingAddress: z.string(),
    },
    outputSchema: {
      orderId: z.string(),
      customerId: z.string(),
      paymentToken: z.string(),
      shippingAddress: z.string(),
      lineItems: z.array(
        z.object({
          sku: z.string(),
          name: z.string(),
          quantity: z.number(),
          unitPrice: z.number(),
        })
      ),
      subtotal: z.number(),
      tax: z.number(),
      total: z.number(),
    },
    callbacks: {
      run: async ({ input }) => {
        const lineItems: {
          sku: string;
          name: string;
          quantity: number;
          unitPrice: number;
        }[] = [];

        for (const item of input.items) {
          const product = INVENTORY[item.sku];

          if (!product) {
            return { success: false, error: `Unknown SKU: ${item.sku}` };
          }
          if (product.stock < item.quantity) {
            return {
              success: false,
              error: `Insufficient stock for ${product.name} (requested ${item.quantity}, available ${product.stock})`,
            };
          }

          lineItems.push({
            sku: item.sku,
            name: product.name,
            quantity: item.quantity,
            unitPrice: product.price,
          });
        }

        const subtotal = lineItems.reduce(
          (sum, li) => sum + li.unitPrice * li.quantity,
          0
        );
        const tax = Math.round(subtotal * 0.08 * 100) / 100;
        const total = Math.round((subtotal + tax) * 100) / 100;

        return {
          success: true,
          data: {
            orderId: input.orderId,
            customerId: input.customerId,
            paymentToken: input.paymentToken,
            shippingAddress: input.shippingAddress,
            lineItems,
            subtotal,
            tax,
            total,
          },
        };
      },
    },
  }
);

// ---------------------------------------------------------------------------
// Step 2 — process_payment
// ---------------------------------------------------------------------------

const processPayment = new McpActivityTool(
  "process_payment",
  "Authorises and captures payment for the order total",
  {
    inputSchema: {
      paymentToken: z.string(),
      amount: z.number(),
      currency: z.string(),
    },
    outputSchema: {
      transactionId: z.string(),
      status: z.enum(["approved", "declined"]),
      last4: z.string(),
    },
    callbacks: {
      run: async ({ input }) => {
        // Simulate a decline for the test token "tok_declined"
        if (input.paymentToken === "tok_declined") {
          return {
            success: true,
            data: {
              transactionId: "",
              status: "declined" as const,
              last4: "0000",
            },
          };
        }

        return {
          success: true,
          data: {
            transactionId: `TXN-${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
            status: "approved" as const,
            last4: input.paymentToken.slice(-4),
          },
        };
      },
    },
  }
);

// ---------------------------------------------------------------------------
// Step 3 — create_shipment
//
// Books a carrier and generates a tracking number.
// `data` here is the output of processPayment (transactionId, status, last4).
// We pull the original order details from `memory` since they came from step 1.
// ---------------------------------------------------------------------------

const createShipment = new McpActivityTool(
  "create_shipment",
  "Books a carrier and returns shipment tracking information",
  {
    inputSchema: {
      orderId: z.string(),
      shippingAddress: z.string(),
      transactionId: z.string(),
    },
    outputSchema: {
      shipmentId: z.string(),
      trackingNumber: z.string(),
      carrier: z.string(),
      estimatedDeliveryDays: z.number(),
    },
    callbacks: {
      run: async ({ input }) => {
        const carrier = randomCarrier();
        return {
          success: true,
          data: {
            shipmentId: `SHIP-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
            trackingNumber: randomTrackingNumber(),
            carrier,
            estimatedDeliveryDays: carrier === "USPS" ? 5 : 2,
          },
        };
      },
    },
  }
);

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

const orderWorkflow = new McpWorkflow(
  "order",
  "Processes an e-commerce order: validates stock, charges payment, and books shipment",
  new WorkflowSessionManager(),
  {
    onSuccess: (memory) => {
      const shipment = memory.get("create_shipment");
      const payment = memory.get("process_payment");
      const order = memory.get("validate_order");
      console.error(
        `\n✓ Order ${order?.orderId} complete — ` +
          `charged $${order?.total} (txn ${payment?.transactionId}), ` +
          `tracking: ${shipment?.trackingNumber} via ${shipment?.carrier}`
      );
    },
    onFailure: (error) =>
      console.error(`\n✗ Workflow failed: ${error.message}`),
  }
)
  .step(validateOrder)

  .step(processPayment, {
    // `data` is typed as the output of the previous activity
    inputMapper: (data, _memory) => ({
      paymentToken: data.paymentToken,
      amount: data.total,
      currency: "USD",
    }),
    branches: [
      {
        // Route to a separate notification flow when payment is declined
        when: (result) => result?.status === "declined",
        call: "order_notification_start",
        with: (_result, _input, memory) => ({
          reason: "payment_declined",
          customerId: memory.get("validate_order")?.customerId,
        }),
        description: "Notify customer of payment decline and request new card",
      },
    ],
  })

  .step(createShipment, {
    // We reach back into memory for fields from the earlier validate_order step
    inputMapper: (data, memory) => {
      const order = memory.get("validate_order");
      return {
        orderId: order?.orderId,
        shippingAddress: order?.shippingAddress,
        transactionId: data.transactionId,
      };
    },
    // Only run shipment if payment was actually approved
    condition: (memory) => memory.get("process_payment")?.status === "approved",
  });

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer(
  { name: "order-processing-server", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

orderWorkflow.attachToServer(server);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Order Processing MCP server running on stdio.\n");
  console.error("Available tools:");
  console.error(
    "  order_start    — start a new order (provide orderId, customerId, items, paymentToken, shippingAddress)"
  );
  console.error("  order_continue — advance to the next step");
  console.error("  order_pause    — pause a running order session");
  console.error("  order_cancel   — cancel an order session");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
