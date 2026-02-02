#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import sql from "mssql";
import { z } from "zod";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

/**
 * Database connection configuration schema with strict validation
 * NOTE: connection info is read only from ENV vars (no user input)
 */
const ConfigSchema = z.object({
  server: z.string().min(1, "Server address is required"),
  database: z.string().optional(),
  user: z.string().optional(),
  password: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional().default(1433),
  encrypt: z.boolean().optional().default(true),
  trustServerCertificate: z.boolean().optional().default(false),
  connectionTimeout: z.number().int().min(1000).max(60000).optional().default(30000),
  requestTimeout: z.number().int().min(1000).max(300000).optional().default(30000),
});

type DatabaseConfig = z.infer<typeof ConfigSchema>;

class MSSQLMCPServer {
  private server: McpServer;
  private pool: sql.ConnectionPool | null = null;
  private config: DatabaseConfig | null = null;

  constructor() {
    this.server = new McpServer({
      name: "mssql-mcp-server",
      version: "1.0.0",
    });

    this.setupTools();
    this.setupResources();
  }

  // -----------------------------
  // Security Helpers
  // -----------------------------

  private validateIdentifier(value: string, label: string) {
    const re = /^[a-zA-Z0-9_]+$/;
    if (!re.test(value)) {
      throw new Error(`Invalid ${label}. Use only letters, numbers, and underscore.`);
    }
    return value;
  }

  private assertReadOnlyQuery(query: string) {
    const q = query.trim();

    // Block empty
    if (!q) throw new Error("Query cannot be empty.");

    // Block multi-statement + common injection vectors
    // (If you really need semicolons for some reason, remove this—but it weakens safety.)
    if (q.includes(";")) {
      throw new Error("Only single-statement SELECT queries are allowed (no ';').");
    }

    // Block comments (helps prevent hiding additional logic)
    if (/--|\/\*|\*\//.test(q)) {
      throw new Error("Comments are not allowed in queries.");
    }

    // Allow SELECT or WITH (CTE) but still read-only
    const startsOk = /^(select|with)\b/i.test(q);
    if (!startsOk) {
      throw new Error("Only read-only queries are allowed. Query must start with SELECT or WITH.");
    }

    // Block any obvious write/ddl/privilege keywords (case-insensitive, word-boundary)
    // NOTE: This is defense-in-depth. The real guarantee should be a read-only DB user.
    const forbidden = [
      "insert",
      "update",
      "delete",
      "merge",
      "drop",
      "alter",
      "create",
      "truncate",
      "exec",
      "execute",
      "grant",
      "revoke",
      "deny",
      "backup",
      "restore",
      "dbcc",
      "reconfigure",
      "shutdown",
      "kill",
      "openrowset",
      "opendatasource",
      "xp_cmdshell",
    ];

    const forbiddenRe = new RegExp(`\\b(${forbidden.join("|")})\\b`, "i");
    if (forbiddenRe.test(q)) {
      throw new Error("Only read-only SELECT queries are allowed (write/DDL/exec keywords detected).");
    }
  }

  /**
   * Adds a TOP(n) limit for plain SELECT queries if they don't already have TOP.
   * - Supports SELECT and SELECT DISTINCT
   * - Does NOT modify WITH... queries (CTEs), because safe injection is trickier there.
   */
  private applyTopLimitIfPossible(query: string, limit: number) {
    const q = query.trim();
    if (!/^select\b/i.test(q)) return q; // don't touch CTEs

    // If query already has TOP, don't add
    if (/^select\s+(distinct\s+)?top\s*\(/i.test(q) || /^select\s+(distinct\s+)?top\s+\d+/i.test(q)) {
      return q;
    }

    // Insert TOP right after SELECT or SELECT DISTINCT
    // Examples:
    // - SELECT * FROM ...
    // - SELECT DISTINCT col FROM ...
    return q.replace(/^select\s+(distinct\s+)?/i, (m) => {
      // m is like "select " or "select distinct "
      return `${m}TOP (${limit}) `;
    });
  }

  // -----------------------------
  // Tools
  // -----------------------------

  private setupTools() {
    // Tool: Connect to database (ENV-only)
    this.server.registerTool(
      "connect_database",
      {
        title: "Connect Database",
        description:
          "Connect to MS SQL Server database (ENV-only). For safety, credentials are read only from environment variables.",
        inputSchema: {},
      },
      async () => {
        try {
          const config = ConfigSchema.parse({
            server: process.env.DB_SERVER,
            database: process.env.DB_DATABASE,
            user: process.env.DB_USER,
            password: process.env.DB_PASSWORD,
            port: process.env.DB_PORT ? parseInt(process.env.DB_PORT) : 1433,
            encrypt: process.env.DB_ENCRYPT !== "false",
            trustServerCertificate: process.env.DB_TRUST_SERVER_CERTIFICATE === "true",
            connectionTimeout: process.env.DB_CONNECTION_TIMEOUT
              ? parseInt(process.env.DB_CONNECTION_TIMEOUT)
              : 30000,
            requestTimeout: process.env.DB_REQUEST_TIMEOUT ? parseInt(process.env.DB_REQUEST_TIMEOUT) : 30000,
          });

          if (!config.server) {
            throw new Error("Server is required. Set DB_SERVER in environment variables.");
          }

          await this.connect(config);

          return {
            content: [
              {
                type: "text" as const,
                text: `✅ Connected to SQL Server: ${config.server}${config.database ? ` (DB: ${config.database})` : ""}`,
              },
            ],
          };
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          console.error("❌ Database connection failed:", errorMessage);

          return {
            content: [{ type: "text" as const, text: `❌ Failed to connect: ${errorMessage}` }],
            isError: true,
          };
        }
      }
    );

    /**
     * Tool: Execute query (READ-ONLY)
     * - Only SELECT / WITH
     * - Blocks common write/DDL/exec keywords
     * - Blocks comments + semicolons
     * - Adds TOP(limit) automatically for plain SELECT queries (unless already present)
     */
    this.server.registerTool(
      "execute_query",
      {
        title: "Execute Query (Read-only)",
        description:
          "Execute a READ-ONLY SQL query (SELECT/CTE). Blocks DDL/DML/EXEC and common injection patterns. For safety, use a read-only DB user too.",
        inputSchema: {
          query: z.string().min(1, "Query cannot be empty").describe("READ-ONLY SQL query (SELECT / WITH)"),
          parameters: z
            .record(z.string(), z.any())
            .optional()
            .describe("Query parameters (key-value pairs) - use parameters for user input"),
          limit: z
            .number()
            .int()
            .min(1)
            .max(10000)
            .optional()
            .default(200)
            .describe("Max rows for plain SELECT queries via TOP(n) (default 200). Not applied to WITH... queries."),
        },
      },
      async ({ query, parameters, limit }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first using connect_database.");

          this.assertReadOnlyQuery(query);

          const safeQuery = this.applyTopLimitIfPossible(query, limit);

          const request = this.pool.request();

          if (parameters) {
            for (const [key, value] of Object.entries(parameters)) {
              request.input(key, value);
            }
          }

          const startTime = Date.now();
          const result = await request.query(safeQuery);
          const executionTime = Date.now() - startTime;

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    queryApplied: safeQuery,
                    recordset: result.recordset,
                    rowsAffected: result.rowsAffected,
                    output: result.output,
                    executionTime: `${executionTime}ms`,
                    parametersUsed: parameters ? Object.keys(parameters).length : 0,
                    note:
                      /^select\b/i.test(query.trim())
                        ? `TOP(${limit}) auto-applied if no TOP was present.`
                        : "TOP limit not auto-applied for WITH... queries.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          console.error("❌ Query execution failed:", errorMessage);

          return {
            content: [{ type: "text" as const, text: `❌ Query execution failed: ${errorMessage}` }],
            isError: true,
          };
        }
      }
    );

    // Tool: Get database schema (SAFE: parameterized + validated)
    this.server.registerTool(
      "get_schema",
      {
        title: "Get Schema",
        description: "Get database schema objects (tables, views, procedures, functions).",
        inputSchema: {
          objectType: z.enum(["tables", "views", "procedures", "functions", "all"]).optional().default("tables"),
          schemaName: z.string().optional().describe("Schema name to filter (letters/numbers/underscore)"),
        },
      },
      async ({ objectType, schemaName }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const safeSchema = schemaName ? this.validateIdentifier(schemaName, "schemaName") : null;

          const parts: string[] = [];
          const req = this.pool.request();

          if (safeSchema) req.input("schemaName", sql.NVarChar, safeSchema);

          if (objectType === "tables" || objectType === "all") {
            parts.push(`
              SELECT 
                TABLE_SCHEMA,
                TABLE_NAME,
                TABLE_TYPE,
                'table' as OBJECT_TYPE
              FROM INFORMATION_SCHEMA.TABLES
              ${safeSchema ? "WHERE TABLE_SCHEMA = @schemaName" : ""}
            `);
          }

          if (objectType === "views" || objectType === "all") {
            parts.push(`
              SELECT 
                TABLE_SCHEMA,
                TABLE_NAME,
                'VIEW' as TABLE_TYPE,
                'view' as OBJECT_TYPE
              FROM INFORMATION_SCHEMA.VIEWS
              ${safeSchema ? "WHERE TABLE_SCHEMA = @schemaName" : ""}
            `);
          }

          if (objectType === "procedures" || objectType === "all") {
            parts.push(`
              SELECT 
                ROUTINE_SCHEMA as TABLE_SCHEMA,
                ROUTINE_NAME as TABLE_NAME,
                'PROCEDURE' as TABLE_TYPE,
                'procedure' as OBJECT_TYPE
              FROM INFORMATION_SCHEMA.ROUTINES
              WHERE ROUTINE_TYPE = 'PROCEDURE'
              ${safeSchema ? "AND ROUTINE_SCHEMA = @schemaName" : ""}
            `);
          }

          if (objectType === "functions" || objectType === "all") {
            parts.push(`
              SELECT 
                ROUTINE_SCHEMA as TABLE_SCHEMA,
                ROUTINE_NAME as TABLE_NAME,
                'FUNCTION' as TABLE_TYPE,
                'function' as OBJECT_TYPE
              FROM INFORMATION_SCHEMA.ROUTINES
              WHERE ROUTINE_TYPE = 'FUNCTION'
              ${safeSchema ? "AND ROUTINE_SCHEMA = @schemaName" : ""}
            `);
          }

          const query = parts.join(" UNION ALL ") + " ORDER BY TABLE_SCHEMA, TABLE_NAME";
          const result = await req.query(query);

          return { content: [{ type: "text" as const, text: JSON.stringify(result.recordset, null, 2) }] };
        } catch (error) {
          return {
            content: [
              { type: "text" as const, text: `Schema query failed: ${error instanceof Error ? error.message : String(error)}` },
            ],
            isError: true,
          };
        }
      }
    );

    // Tool: Describe table (parameterized)
    this.server.registerTool(
      "describe_table",
      {
        title: "Describe Table",
        description: "Get detailed structure of a specific table",
        inputSchema: {
          tableName: z.string().describe("Name of the table"),
          schemaName: z.string().optional().default("dbo").describe("Schema name"),
        },
      },
      async ({ tableName, schemaName }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const safeSchema = this.validateIdentifier(schemaName, "schemaName");

          const query = `
            SELECT 
              COLUMN_NAME,
              DATA_TYPE,
              CHARACTER_MAXIMUM_LENGTH,
              NUMERIC_PRECISION,
              NUMERIC_SCALE,
              IS_NULLABLE,
              COLUMN_DEFAULT,
              ORDINAL_POSITION
            FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_NAME = @tableName 
              AND TABLE_SCHEMA = @schemaName
            ORDER BY ORDINAL_POSITION
          `;

          const result = await this.pool
            .request()
            .input("tableName", sql.NVarChar, tableName)
            .input("schemaName", sql.NVarChar, safeSchema)
            .query(query);

          return { content: [{ type: "text" as const, text: JSON.stringify(result.recordset, null, 2) }] };
        } catch (error) {
          return {
            content: [
              { type: "text" as const, text: `Table description failed: ${error instanceof Error ? error.message : String(error)}` },
            ],
            isError: true,
          };
        }
      }
    );

    // Tool: Connection status
    this.server.registerTool(
      "connection_status",
      {
        title: "Connection Status",
        description: "Check current database connection status with detailed information",
        inputSchema: {},
      },
      async () => {
        const isConnected = this.pool?.connected || false;

        const status = {
          connected: isConnected,
          server: this.config?.server || "Not configured",
          database: this.config?.database || "Not specified",
          port: this.config?.port || "Not specified",
          connectionTime: isConnected ? new Date().toISOString() : null,
          security: {
            mode: "READ_ONLY_TOOLS",
            note: "Still recommended: use a read-only DB user (db_datareader) + VIEW DEFINITION for proc text.",
          },
          poolInfo: this.pool
            ? {
                size: this.pool.size,
                available: this.pool.available,
                pending: this.pool.pending,
                borrowed: this.pool.borrowed,
              }
            : null,
        };

        return { content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }] };
      }
    );

    // Tool: Disconnect
    this.server.registerTool(
      "disconnect_database",
      {
        title: "Disconnect Database",
        description: "Disconnect from the current database",
        inputSchema: {},
      },
      async () => {
        try {
          if (this.pool) {
            await this.pool.close();
            this.pool = null;
            this.config = null;
          }

          return { content: [{ type: "text" as const, text: "Successfully disconnected from database" }] };
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: `Disconnect failed: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );

    // Tool: Get table data (validated identifiers + optional where/order + paging)
    this.server.registerTool(
      "get_table_data",
      {
        title: "Get Table Data",
        description: "Read rows from a table with optional filtering, pagination and input validation",
        inputSchema: {
          tableName: z
            .string()
            .min(1)
            .regex(/^[a-zA-Z0-9_]+$/, "Table name can only contain letters, numbers, and underscores")
            .describe("Name of the table"),
          schemaName: z
            .string()
            .regex(/^[a-zA-Z0-9_]+$/, "Schema name can only contain letters, numbers, and underscores")
            .optional()
            .default("dbo")
            .describe("Schema name"),
          limit: z.number().int().min(1).max(10000).optional().default(100).describe("Max rows (1-10000)"),
          offset: z.number().int().min(0).optional().default(0).describe("Rows to skip"),
          whereClause: z.string().optional().describe("WHERE clause (without WHERE) - use parameters for values"),
          orderBy: z.string().optional().describe("ORDER BY clause (without ORDER BY)"),
          parameters: z.record(z.string(), z.any()).optional().describe("Parameters for WHERE clause"),
        },
      },
      async ({ tableName, schemaName, limit, offset, whereClause, orderBy, parameters }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const safeTable = this.validateIdentifier(tableName, "tableName");
          const safeSchema = this.validateIdentifier(schemaName, "schemaName");

          let query = `SELECT * FROM [${safeSchema}].[${safeTable}]`;
          const request = this.pool.request();

          if (whereClause) {
            if (parameters) {
              for (const [key, value] of Object.entries(parameters)) {
                request.input(key, value);
              }
            }
            query += ` WHERE ${whereClause}`;
          }

          if (orderBy) {
            const orderByPattern =
              /^([\[\]a-zA-Z0-9_.]+(\s+(ASC|DESC))?)((\s*,\s*)[\[\]a-zA-Z0-9_.]+(\s+(ASC|DESC))?)*$/i;
            if (!orderByPattern.test(orderBy)) {
              throw new Error("Invalid ORDER BY clause. Only column names, commas, ASC/DESC allowed.");
            }
            query += ` ORDER BY ${orderBy}`;
          } else {
            query += ` ORDER BY (SELECT NULL)`;
          }

          query += ` OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`;

          const startTime = Date.now();
          const result = await request.query(query);
          const executionTime = Date.now() - startTime;

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    data: result.recordset,
                    metadata: {
                      rowCount: result.recordset.length,
                      offset,
                      limit,
                      executionTime: `${executionTime}ms`,
                      table: `${safeSchema}.${safeTable}`,
                      hasWhereClause: !!whereClause,
                      parametersUsed: parameters ? Object.keys(parameters).length : 0,
                    },
                  },
                  null,
                  2
                ),
              },
            ],
          };
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          console.error("❌ Get table data failed:", errorMessage);

          return {
            content: [{ type: "text" as const, text: `❌ Get table data failed: ${errorMessage}` }],
            isError: true,
          };
        }
      }
    );

    // -----------------------------
    // Stored Procedure READ-ONLY tools
    // -----------------------------

    this.server.registerTool(
      "list_procedures",
      {
        title: "List Procedures",
        description: "List stored procedures (optionally filtered by schema). Read-only.",
        inputSchema: {
          schemaName: z.string().optional().default("dbo"),
        },
      },
      async ({ schemaName }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const safeSchema = this.validateIdentifier(schemaName, "schemaName");

          const query = `
            SELECT 
              s.name AS schemaName,
              p.name AS procedureName,
              p.create_date,
              p.modify_date
            FROM sys.procedures p
            JOIN sys.schemas s ON p.schema_id = s.schema_id
            WHERE s.name = @schemaName
            ORDER BY p.name;
          `;

          const result = await this.pool.request().input("schemaName", sql.NVarChar, safeSchema).query(query);

          return { content: [{ type: "text" as const, text: JSON.stringify(result.recordset, null, 2) }] };
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: `List procedures failed: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );

    this.server.registerTool(
      "describe_procedure",
      {
        title: "Describe Procedure",
        description: "Get stored procedure parameters and basic info. Read-only.",
        inputSchema: {
          procedureName: z.string(),
          schemaName: z.string().optional().default("dbo"),
        },
      },
      async ({ procedureName, schemaName }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const safeSchema = this.validateIdentifier(schemaName, "schemaName");
          const safeProc = this.validateIdentifier(procedureName, "procedureName");

          const query = `
            SELECT
              s.name AS schemaName,
              p.name AS procedureName,
              prm.name AS parameterName,
              TYPE_NAME(prm.user_type_id) AS dataType,
              prm.max_length,
              prm.precision,
              prm.scale,
              prm.is_output,
              prm.has_default_value
            FROM sys.procedures p
            JOIN sys.schemas s ON p.schema_id = s.schema_id
            LEFT JOIN sys.parameters prm ON prm.object_id = p.object_id
            WHERE s.name = @schemaName AND p.name = @procedureName
            ORDER BY prm.parameter_id;
          `;

          const result = await this.pool.request()
            .input("schemaName", sql.NVarChar, safeSchema)
            .input("procedureName", sql.NVarChar, safeProc)
            .query(query);

          return { content: [{ type: "text" as const, text: JSON.stringify(result.recordset, null, 2) }] };
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: `Describe procedure failed: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );

    this.server.registerTool(
      "get_procedure_definition",
      {
        title: "Get Procedure Definition",
        description: "Get the T-SQL definition of a stored procedure (requires VIEW DEFINITION). Read-only.",
        inputSchema: {
          procedureName: z.string(),
          schemaName: z.string().optional().default("dbo"),
        },
      },
      async ({ procedureName, schemaName }) => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const safeSchema = this.validateIdentifier(schemaName, "schemaName");
          const safeProc = this.validateIdentifier(procedureName, "procedureName");

          const query = `
            SELECT 
              m.definition
            FROM sys.sql_modules m
            INNER JOIN sys.objects o ON m.object_id = o.object_id
            INNER JOIN sys.schemas s ON o.schema_id = s.schema_id
            WHERE o.type = 'P' AND s.name = @schemaName AND o.name = @procedureName;
          `;

          const result = await this.pool.request()
            .input("schemaName", sql.NVarChar, safeSchema)
            .input("procedureName", sql.NVarChar, safeProc)
            .query(query);

          const definition = result.recordset?.[0]?.definition ?? null;

          return {
            content: [{ type: "text" as const, text: definition ? definition : "No definition found (or no permission)." }],
          };
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: `Get procedure definition failed: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );

    // Tool: List databases (read-only)
    this.server.registerTool(
      "list_databases",
      {
        title: "List Databases",
        description: "List databases on the connected SQL Server instance (read-only).",
        inputSchema: {},
      },
      async () => {
        try {
          if (!this.pool) throw new Error("No database connection. Please connect first.");

          const query = `
            SELECT 
              name,
              database_id,
              create_date,
              collation_name,
              state_desc,
              user_access_desc,
              is_read_only,
              recovery_model_desc
            FROM sys.databases
            ORDER BY name
          `;

          const result = await this.pool.request().query(query);

          return { content: [{ type: "text" as const, text: JSON.stringify(result.recordset, null, 2) }] };
        } catch (error) {
          return {
            content: [{ type: "text" as const, text: `List databases failed: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        }
      }
    );
  }

  // -----------------------------
  // Resources
  // -----------------------------

  private setupResources() {
    this.server.registerResource(
      "connection-info",
      "mssql://connection/info",
      {
        title: "Connection Info",
        description: "Current MSSQL connection information",
        mimeType: "application/json",
      },
      async () => {
        const info = {
          connected: this.pool?.connected || false,
          config: this.config
            ? {
                server: this.config.server,
                database: this.config.database,
                port: this.config.port,
              }
            : null,
        };

        return {
          contents: [
            {
              uri: "mssql://connection/info",
              text: JSON.stringify(info, null, 2),
              mimeType: "application/json",
            },
          ],
        };
      }
    );
  }

  // -----------------------------
  // Connection
  // -----------------------------

  private async connect(config: DatabaseConfig) {
    try {
      if (this.pool) {
        console.error("Closing existing connection...");
        await this.pool.close();
      }

      console.error(`Connecting to ${config.server}:${config.port}`);

      this.pool = new sql.ConnectionPool({
        server: config.server,
        database: config.database,
        user: config.user,
        password: config.password,
        port: config.port,
        options: {
          encrypt: config.encrypt,
          trustServerCertificate: config.trustServerCertificate,
          enableArithAbort: true,
        },
        connectionTimeout: config.connectionTimeout,
        requestTimeout: config.requestTimeout,
        pool: {
          max: 10,
          min: 0,
          idleTimeoutMillis: 30000,
        },
      });

      this.pool.on("connect", () => console.error("Database connected"));
      this.pool.on("error", (err: Error) => console.error("Database error:", err));

      await this.pool.connect();
      this.config = config;

      console.error(`Connected to ${config.server}${config.database ? `/${config.database}` : ""}`);
    } catch (error) {
      console.error("Connection failed:", error);
      if (this.pool) {
        try {
          await this.pool.close();
        } catch (closeError) {
          console.error("Error closing failed connection:", closeError);
        }
        this.pool = null;
      }
      this.config = null;
      throw error;
    }
  }

  // -----------------------------
  // Run
  // -----------------------------

  async run() {
    const transport = new StdioServerTransport();

    const shutdown = async (signal: string) => {
      console.error(`\nShutting down (${signal})...`);

      try {
        if (this.pool) {
          console.error("Closing database connection...");
          await this.pool.close();
          console.error("Database connection closed");
        }
      } catch (error) {
        console.error("Shutdown error:", error);
      }

      console.error("Server stopped");
      process.exit(0);
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGUSR2", () => shutdown("SIGUSR2"));

    process.on("uncaughtException", (error) => {
      console.error("Uncaught Exception:", error);
      shutdown("uncaughtException");
    });

    process.on("unhandledRejection", (reason) => {
      console.error("Unhandled Rejection:", reason);
      shutdown("unhandledRejection");
    });

    console.error("MSSQL MCP Server v1.0.0 (READ-ONLY) starting...");
    await this.server.connect(transport);
    console.error("Server ready");
  }
}

// Start the server
const server = new MSSQLMCPServer();
server.run().catch((error) => {
  console.error("Server failed to start:", error);
  process.exit(1);
});
