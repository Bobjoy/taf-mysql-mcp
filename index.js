#!/usr/bin/env node
'use strict';

// 命令行直连入口（--version / --help / 一条 SQL）在加载任何重依赖之前处理：
// 不用等 @taf/taf-rpc 初始化，输出也走原生 stdout。
const { parseArgs, initConfig, CONFIG_PATH } = require( './config' );

const OVERVIEW = `用法:
  taf-mysql-mcp / tmm [--config <配置文件>]     启动 MCP server（stdio）
  tmm "select * from <表> limit 10"             直连执行一条 SQL，输出结果后退出
  taf-mysql-mcp init                            在当前目录生成模板配置文件
  taf-mysql-mcp --version | -v                  查看版本
  taf-mysql-mcp --help | -h                     本帮助`;

const USAGE = `配置只有一个入口：默认读 <cwd>/${CONFIG_PATH}，也可以指定别的文件：
  taf-mysql-mcp init                        生成模板配置文件（已存在不覆盖）
  taf-mysql-mcp --config /path/to/config.json
  taf-mysql-mcp /path/to/config.json

内容形如：
  {
    "servant":    "<应用名>.TgDataAsyncServer.TgDataAsyncObj@tcp -h <host> -t 60000 -p <port>",
    "allowWrite": false,
    "maxRows":    200,
    "timeoutMs":  30000,
    "version":    2
  }

servant 必须是完整值。本工具不猜应用名、不内置任何地址，也不提供默认环境，
不接受环境变量，也只认这一个文件（或 --config 指定的那一个）——配置文件不在就报错，
避免本意连测试库实际连上生产。

allowWrite=true 放开 INSERT/UPDATE/DELETE/REPLACE，以及 ALTER/CREATE/DROP/TRUNCATE 等 DDL。
timeoutMs 是单次查询等待上限——TAF 客户端自身的超时很长，servant 配错时会一直挂着，靠这个值兜住。
version 是数据访问服务的协议版本：1 靠 param 里的 'SKIP_SQL_CHECK' 跳过 SQL 检查，2（默认）改走 option.skipSqlCheck。`;

const HELP = `${OVERVIEW}\n\n${USAGE}`;

let args;
try {
  args = parseArgs( process.argv.slice( 2 ) );
} catch ( err ) {
  console.error( `${err.message}\n\n${HELP}` );
  process.exit( 1 );
}

if ( args.version ) {
  process.stdout.write( `taf-mysql-mcp v${require( './package.json' ).version}\n`, () => process.exit( 0 ) );
  return;
}
if ( args.help ) {
  process.stdout.write( `${HELP}\n`, () => process.exit( 0 ) );
  return;
}
if ( args.init ) {
  let created;
  try {
    created = initConfig( process.cwd(), args.configPath );
  } catch ( err ) {
    console.error( err.message );
    process.exit( 1 );
  }
  process.stdout.write(
    `已生成模板配置 ${created}\nservant 填成 <应用名>.TgDataAsyncServer.TgDataAsyncObj@tcp -h <host> -t 60000 -p <port> 后即可启动。\n`,
    () => process.exit( 0 )
  );
  return;
}

// @taf/taf-rpc 会在初始化与后台 endpoint 刷新时 console.log 到 stdout，
// 而 stdio transport 的行分隔 JSON-RPC 一旦被非 JSON 行污染就会整体失效。
// 必须在 require 之前把这些出口改道到 stderr。
console.log = console.info = console.debug = console.warn = ( ...args ) => console.error( '[taf]', ...args );

const { McpServer } = require( '@modelcontextprotocol/sdk/server/mcp.js' );
const { StdioServerTransport } = require( '@modelcontextprotocol/sdk/server/stdio.js' );
const { z } = require( 'zod' );
const { classifySql } = require( './sql-policy' );
const { loadConfig } = require( './config' );
const { ETG: DB } = require( './TgDataAsyncProxy' );

let Taf;
try {
  Taf = require( '@taf/taf-rpc' );
} catch {
  console.error( '缺少 TAF RPC 客户端 @taf/taf-rpc（在公司私有 npm 源上），请先安装。' );
  process.exit( 1 );
}

function createPool( servant, timeoutMs ) {
  const communicator = Taf.Communicator.New();
  communicator.setProperty( 'timeout', timeoutMs );
  const proxy = communicator.stringToProxy( DB.TgDataAsyncProxy, servant, '', { keepAlive: true, heartInterval: 20000 } );
  return {
    // 生成的 JCE 代理只认 SelectReq，返回值也要按 response.return / stRsp 拆包
    select( sql, param = [], option ) {
      const req = new DB.SelectReq();
      const body = { sql, param: JSON.stringify( param ) };
      // v1 网关不认识 option 字段，调用方不给就不下发
      if ( option ) body.option = JSON.stringify( option );
      req.readFromObject( body );
      return proxy.select( req ).then( ret => {
        const { return: iRet, arguments: args } = ret.response;
        return iRet === 0 ? args.stRsp.toObject() : { iRet, error: args.stRsp.error };
      } );
    },
  };
}

let loaded;
try {
  loaded = loadConfig( process.cwd(), args.configPath );
} catch ( err ) {
  console.error( `${err.message}\n\n${HELP}` );
  process.exit( 1 );
}

const { config, warnings, filePath } = loaded;
for ( const warning of warnings ) console.error( `[config] ${warning}` );
console.error( `[config] 已读取 ${filePath} | ${config.allowWrite ? '可读可写' : '只读'} | maxRows=${config.maxRows} | timeoutMs=${config.timeoutMs} | version=${config.version}` );

const pool = createPool( config.servant, config.timeoutMs );

function text( content, isError = false ) {
  return { content: [ { type: 'text', text: content } ], isError };
}

// TAF 调用失败时 reject 的不是 Error，而是 { request, response } 结构
function reasonOf( err ) {
  if ( err instanceof Error ) return err.message;
  const remote = err && err.response && err.response.error;
  if ( remote ) return `${remote.code ?? ''} ${remote.message || remote}`.trim();
  const message = err && err.message;
  return message || JSON.stringify( err ) || String( err );
}

async function runQuery( sql ) {
  let ret;
  try {
    ret = await Promise.race( [
      // v1 网关靠 param 里的 'SKIP_SQL_CHECK' 跳过 SQL 检查，v2 起改走 option.skipSqlCheck
      config.version === 1
        ? pool.select( sql, [ 'SKIP_SQL_CHECK' ] )
        : pool.select( sql, [], { skipSqlCheck: true } ),
      new Promise( ( _, reject ) => setTimeout( () => reject( new Error( 'TIMEOUT' ) ), config.timeoutMs ) ),
    ] );
  } catch ( err ) {
    if ( err.message === 'TIMEOUT' ) {
      return text( `查询超时（${config.timeoutMs}ms 未返回）。多半是 servant 地址或对象名不对，或当前网络到不了该环境。可调整 timeoutMs。`, true );
    }
    return text( `TAF 调用失败：${reasonOf( err )}`, true );
  }

  if ( ret.iRet !== 0 ) {
    return text( `查询失败 iRet=${ret.iRet}|${ret.error || '未知错误'}`, true );
  }

  let rows;
  try {
    rows = JSON.parse( ret.result );
  } catch {
    return text( `执行完成，未返回结果集。原始返回：${ret.result}` );
  }
  // 网关执行不了这条 SQL 时返回字面量 false（语法错误、SHOW/DESC/EXPLAIN 等都是这个形状）
  if ( rows === false ) {
    return text( '数据访问服务没有返回结果集：这条 SQL 网关执行不了（SHOW TABLES / DESC / EXPLAIN 以及部分 DDL 都是这个返回）。查表清单用 select table_name from information_schema.tables where table_schema = database()，查字段用 information_schema.columns。', true );
  }

  if ( !Array.isArray( rows ) ) return text( JSON.stringify( rows ) );
  if ( !rows.length ) return text( '0 行' );

  const shown = rows.slice( 0, config.maxRows );
  const notice = rows.length > config.maxRows
    ? `\n共 ${rows.length} 行，仅返回前 ${config.maxRows} 行（放大请调整 maxRows 或在 SQL 里加 LIMIT）`
    : '';
  return text( `${shown.length} 行${notice}\n${JSON.stringify( shown )}` );
}

// 直连模式：命令行直接给一条 SQL，走同一套 classifySql + runQuery，输出后退出，不启动 MCP server。
// TAF 心跳定时器不会让进程自然退出，所以必须显式 exit；退出码 0 成功、1 失败/被拒。
if ( args.sql ) {
  const verdict = classifySql( args.sql, config.allowWrite );
  if ( verdict.decision === 'reject' ) {
    console.error( `已拒绝：${verdict.reason}` );
    process.exit( 1 );
  }
  runQuery( args.sql ).then(
    t => process.stdout.write( `${t.content[ 0 ].text}\n`, () => process.exit( t.isError ? 1 : 0 ) ),
    err => {
      console.error( `执行异常：${err.message}` );
      process.exit( 1 );
    }
  );
  return;
}

const server = new McpServer( { name: 'taf-mysql-mcp', version: require( './package.json' ).version } );server.registerTool(
  'query',
  {
    title: '查询 MySQL（经 TAF 数据访问服务）',
    description: [
      '经 TAF 数据访问服务查询 MySQL。',
      '一次只传一条 SQL，结尾分号可省。',
      config.allowWrite
        ? '允许 SELECT 以及 INSERT/UPDATE/DELETE/REPLACE，外加 ALTER/CREATE/DROP/TRUNCATE 等 DDL。'
        : '当前只读：仅允许 SELECT，DDL 一律拒绝。',
      '该服务只支持 SELECT 族语句：SHOW TABLES / DESC / EXPLAIN 不生效，查表清单用 select table_name from information_schema.tables where table_schema = database()，查字段用 information_schema.columns。',
      '跨库查询用全限定表名，如 <库名>.<表名>。',
      `未加 LIMIT 的大表查询最多返回 ${config.maxRows} 行，会被截断。`,
    ].join( ' ' ),
    inputSchema: {
      sql: z.string().min( 1 ).describe( '单条 SQL 语句' ),
    },
  },
  async ( { sql } ) => {
    const verdict = classifySql( sql, config.allowWrite );
    if ( verdict.decision === 'reject' ) return text( `已拒绝：${verdict.reason}`, true );
    try {
      return await runQuery( sql );
    } catch ( err ) {
      return text( `执行异常：${err.message}`, true );
    }
  }
);

server.connect( new StdioServerTransport() ).catch( err => {
  console.error( 'taf-mysql-mcp 启动失败:', err );
  process.exit( 1 );
} );
