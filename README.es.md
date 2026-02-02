# Servidor MSSQL MCP (Solo Lectura)

Un servidor Model Context Protocol (MCP) que proporciona acceso de solo lectura a bases de datos Microsoft SQL Server. Este servidor permite explorar y consultar bases de datos de forma segura a través de una interfaz estandarizada.

## Características

- 🔒 **Operaciones de solo lectura** - Todas las consultas se validan para prevenir modificaciones de datos
- 🔐 **Seguro por defecto** - Las credenciales se leen solo desde variables de entorno
- 📊 **Exploración de esquema** - Descubre tablas, vistas, procedimientos y funciones
- 🔍 **Ejecución de consultas** - Ejecuta consultas SELECT con límites de seguridad automáticos
- 📝 **Inspección de procedimientos** - Visualiza definiciones y parámetros de procedimientos
- 🛡️ **Validación de entrada** - Validación estricta de identificadores y patrones de consulta

## Instalación

```bash
npm install
```

## Configuración

Crea un archivo `.env` con tus credenciales de base de datos:

```env
DB_SERVER=direccion-del-servidor
DB_DATABASE=nombre-de-la-base-de-datos
DB_USER=tu-usuario
DB_PASSWORD=tu-contraseña
DB_PORT=1433
DB_ENCRYPT=true
DB_TRUST_SERVER_CERTIFICATE=false
DB_CONNECTION_TIMEOUT=30000
DB_REQUEST_TIMEOUT=30000
```

## Uso

Ejecuta el servidor:

```bash
npm start
# o
node server.ts
```

El servidor se comunica vía stdio y sigue el protocolo MCP.

## Herramientas Disponibles

### 1. `connect_database`

**Propósito:** Establecer una conexión a una base de datos Microsoft SQL Server.

**Descripción:** Se conecta a la base de datos usando credenciales solo desde variables de entorno. Esto asegura la seguridad al prevenir la inyección de credenciales a través de entrada del usuario.

**Parámetros:** Ninguno (usa variables de entorno)

**Retorna:** Mensaje de estado de conexión

**Ejemplo:**
```json
{
  "content": [{
    "type": "text",
    "text": "✅ Conectado a SQL Server: nombre-servidor (BD: nombre-base-datos)"
  }]
}
```

---

### 2. `execute_query`

**Propósito:** Ejecutar consultas SQL de solo lectura (sentencias SELECT o CTEs).

**Descripción:** 
- Solo permite consultas SELECT y WITH (CTE)
- Bloquea palabras clave DDL, DML y de ejecución
- Aplica automáticamente TOP(limit) a consultas SELECT simples si no está presente
- Soporta consultas parametrizadas para entrada segura del usuario
- Bloquea comentarios y punto y coma para prevenir inyección

**Parámetros:**
- `query` (string, requerido): Consulta SQL que comience con SELECT o WITH
- `parameters` (objeto, opcional): Pares clave-valor para consultas parametrizadas
- `limit` (número, opcional, por defecto: 200): Filas máximas retornadas (1-10000)

**Retorna:** Resultados de la consulta con metadatos (tiempo de ejecución, conteo de filas, etc.)

**Ejemplo:**
```json
{
  "query": "SELECT * FROM clients WHERE id = @id",
  "parameters": { "id": 123 },
  "limit": 100
}
```

---

### 3. `get_schema`

**Propósito:** Obtener información del esquema de la base de datos (tablas, vistas, procedimientos, funciones).

**Descripción:** Lista objetos de la base de datos filtrados por tipo y opcionalmente por nombre de esquema. Todos los identificadores se validan para prevenir inyección SQL.

**Parámetros:**
- `objectType` (enum, opcional, por defecto: "tables"): Uno de: "tables", "views", "procedures", "functions", "all"
- `schemaName` (string, opcional): Filtrar por nombre de esquema (solo alfanumérico y guión bajo)

**Retorna:** Array de objetos del esquema con sus metadatos

**Ejemplo:**
```json
{
  "objectType": "all",
  "schemaName": "dbo"
}
```

---

### 4. `describe_table`

**Propósito:** Obtener información detallada de la estructura de una tabla específica.

**Descripción:** Retorna información de columnas incluyendo tipos de datos, nulabilidad, valores por defecto y posiciones ordinales. Los nombres de esquema y tabla se validan.

**Parámetros:**
- `tableName` (string, requerido): Nombre de la tabla
- `schemaName` (string, opcional, por defecto: "dbo"): Nombre del esquema

**Retorna:** Array de definiciones de columnas

**Ejemplo:**
```json
{
  "tableName": "clients",
  "schemaName": "dbo"
}
```

---

### 5. `connection_status`

**Propósito:** Verificar el estado actual de la conexión a la base de datos y su configuración.

**Descripción:** Retorna información detallada de la conexión incluyendo servidor, base de datos, puerto, estadísticas del pool de conexiones y modo de seguridad.

**Parámetros:** Ninguno

**Retorna:** Objeto de estado de conexión con:
- `connected`: Booleano indicando el estado de conexión
- `server`: Dirección del servidor
- `database`: Nombre de la base de datos
- `port`: Número de puerto
- `connectionTime`: Marca de tiempo ISO de la conexión
- `security`: Información del modo de seguridad
- `poolInfo`: Estadísticas del pool de conexiones

---

### 6. `disconnect_database`

**Propósito:** Cerrar la conexión actual a la base de datos.

**Descripción:** Cierra de forma segura el pool de conexiones y limpia recursos.

**Parámetros:** Ninguno

**Retorna:** Mensaje de éxito

---

### 7. `get_table_data`

**Propósito:** Leer filas de una tabla con filtrado opcional, paginación y ordenamiento.

**Descripción:** 
- Valida nombres de tabla y esquema
- Soporta cláusulas WHERE con valores parametrizados
- Soporta ORDER BY con validación
- Implementa OFFSET/FETCH para paginación
- Máximo 10,000 filas por solicitud

**Parámetros:**
- `tableName` (string, requerido): Nombre de la tabla (solo alfanumérico y guión bajo)
- `schemaName` (string, opcional, por defecto: "dbo"): Nombre del esquema
- `limit` (número, opcional, por defecto: 100): Filas máximas (1-10000)
- `offset` (número, opcional, por defecto: 0): Filas a omitir
- `whereClause` (string, opcional): Cláusula WHERE sin la palabra clave WHERE
- `orderBy` (string, opcional): Cláusula ORDER BY sin las palabras clave ORDER BY
- `parameters` (objeto, opcional): Parámetros para la cláusula WHERE

**Retorna:** Datos de la tabla con metadatos (conteo de filas, tiempo de ejecución, etc.)

**Ejemplo:**
```json
{
  "tableName": "clients",
  "schemaName": "dbo",
  "limit": 50,
  "offset": 0,
  "whereClause": "age > @minAge",
  "orderBy": "name ASC",
  "parameters": { "minAge": 18 }
}
```

---

### 8. `list_procedures`

**Propósito:** Listar procedimientos almacenados en un esquema específico.

**Descripción:** Retorna todos los procedimientos almacenados con sus fechas de creación y modificación. El nombre del esquema se valida.

**Parámetros:**
- `schemaName` (string, opcional, por defecto: "dbo"): Nombre del esquema para filtrar

**Retorna:** Array de información de procedimientos

**Ejemplo:**
```json
{
  "schemaName": "dbo"
}
```

---

### 9. `describe_procedure`

**Propósito:** Obtener información detallada de parámetros de un procedimiento almacenado.

**Descripción:** Retorna parámetros del procedimiento incluyendo tipos de datos, longitudes, precisión, escala, banderas de salida y valores por defecto. Todos los identificadores se validan.

**Parámetros:**
- `procedureName` (string, requerido): Nombre del procedimiento
- `schemaName` (string, opcional, por defecto: "dbo"): Nombre del esquema

**Retorna:** Array de definiciones de parámetros

**Ejemplo:**
```json
{
  "procedureName": "GetClientInfo",
  "schemaName": "dbo"
}
```

---

### 10. `get_procedure_definition`

**Propósito:** Obtener el código fuente T-SQL de un procedimiento almacenado.

**Descripción:** Retorna la definición completa del procedimiento. Requiere permiso VIEW DEFINITION en la base de datos. Todos los identificadores se validan.

**Parámetros:**
- `procedureName` (string, requerido): Nombre del procedimiento
- `schemaName` (string, opcional, por defecto: "dbo"): Nombre del esquema

**Retorna:** Texto de definición del procedimiento o mensaje de error si no se encuentra/sin permiso

**Ejemplo:**
```json
{
  "procedureName": "GetClientInfo",
  "schemaName": "dbo"
}
```

---

### 11. `list_databases`

**Propósito:** Listar todas las bases de datos en la instancia de SQL Server conectada.

**Descripción:** Retorna información de bases de datos incluyendo IDs, fechas de creación, intercalación, estado, modo de acceso, estado de solo lectura y modelo de recuperación. Operación de solo lectura.

**Parámetros:** Ninguno

**Retorna:** Array de información de bases de datos

---

## Características de Seguridad

### Validación de Consultas
- Solo se permiten consultas SELECT y WITH (CTE)
- Bloquea INSERT, UPDATE, DELETE, DROP, ALTER, CREATE, TRUNCATE, EXEC, etc.
- Bloquea comentarios (`--`, `/* */`)
- Bloquea punto y coma para prevenir ejecución multi-sentencia
- Límite TOP automático para consultas SELECT simples

### Validación de Entrada
- Nombres de tabla: Solo alfanumérico y guión bajo
- Nombres de esquema: Solo alfanumérico y guión bajo
- Consultas parametrizadas: Usa parámetros para entrada del usuario
- Validación ORDER BY: Solo nombres de columnas y ASC/DESC

### Seguridad de Credenciales
- Las credenciales se leen solo desde variables de entorno
- No hay entrada de credenciales a través de parámetros de herramientas
- Recomendado: Usar usuario de base de datos de solo lectura con rol `db_datareader`

## Recursos

### `connection-info`
Un recurso que proporciona información de conexión actual en formato JSON.

**URI:** `mssql://connection/info`

**Contenido:** Objeto JSON con estado de conexión y configuración

## Manejo de Errores

Todas las herramientas retornan respuestas de error estructuradas con mensajes descriptivos. Errores comunes incluyen:
- Conexión no establecida
- Sintaxis de consulta inválida
- Permiso denegado
- Formato de identificador inválido
- Fallos de validación de consulta

## Mejores Prácticas

1. **Siempre usa consultas parametrizadas** cuando incluyas entrada del usuario
2. **Usa límites apropiados** para evitar conjuntos de resultados grandes
3. **Verifica el estado de conexión** antes de ejecutar consultas
4. **Usa nombres de esquema** explícitamente para evitar ambigüedad
5. **Desconecta** cuando termines para liberar recursos

## Limitaciones

- Solo operaciones de solo lectura
- Máximo 10,000 filas por consulta
- Solo consultas de una sentencia (sin punto y coma)
- No se permiten comentarios en consultas
- Requiere permiso VIEW DEFINITION para definiciones de procedimientos

## Versión

Versión actual: **1.0.0**

## Licencia

ISC

## Contribuciones

Este es un servidor MCP de solo lectura diseñado para exploración segura de bases de datos. Las contribuciones deben mantener el enfoque de seguridad primero y la naturaleza de solo lectura del servidor.
