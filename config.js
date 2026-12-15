'use strict';

const fs = require( 'fs' );
const os = require( 'os' );
const path = require( 'path' );

// 默认配置入口：<cwd>/.config/taf-mysql-mcp.json，可用 --config 指定别的文件。
// 除此之外没有第二个来源——不读环境变量、不内置任何环境地址，
// 配置文件不在就报错，避免本意连测试库实际连上生产。
const CONFIG_PATH = path.join( '.config', 'taf-mysql-mcp.json' );

// init 命令生成的模板：非 servant 项都取默认值，servant 留空，loadConfig 会报缺 servant 逼着手填
const TEMPLATE = {
  servant: '',
  allowWrite: false,
  maxRows: 200,
  timeoutMs: 30000,
  version: 2,
};

// 位置参数以 SQL 关键字开头就按 SQL 处理，否则按配置文件路径
const SQL_PREFIX = /^\s*(?:with|select|insert|update|delete|replace|alter|create|drop|truncate|show|desc|describe|explain)\b/i;

const KEYS = {
  servant: true,
  allowWrite: true,
  maxRows: true,
  timeoutMs: true,
  version: true,
};

class ConfigError extends Error {}
const fail = msg => { throw new ConfigError( msg ); };

const truthy = v => v === true || v === 1 || v === '1' || v === 'true';

function positiveInt( key, value, filePath ) {
  if ( Number.isInteger( value ) && value > 0 ) return value;
  if ( typeof value === 'string' && /^\s*\d+\s*$/.test( value ) && Number( value ) > 0 ) return Number( value );
  fail( `${filePath} 里的 ${key} 必须是正整数，给的是 ${JSON.stringify( value )}` );
}

// 数据访问服务协议版本：1 靠 param 里的 'SKIP_SQL_CHECK'，2 起走 option.skipSqlCheck
function version( key, value, filePath ) {
  const num = typeof value === 'string' && /^\s*\d+\s*$/.test( value ) ? Number( value ) : value;
  if ( num === 1 || num === 2 ) return num;
  fail( `${filePath} 里的 ${key} 只支持 1 或 2，给的是 ${JSON.stringify( value )}` );
}

/** 解析命令行参数：--version/-v、--help/-h、init、--config <路径>、裸配置路径、或一条直连执行的 SQL */
function parseArgs( argv ) {
  const result = { version: false, help: false, init: false, sql: '', configPath: '' };
  const given = [];
  for ( let i = 0; i < argv.length; i++ ) {
    const arg = argv[ i ];
    if ( arg === '--version' || arg === '-v' ) result.version = true;
    else if ( arg === '--help' || arg === '-h' ) result.help = true;
    else if ( arg === 'init' ) result.init = true;
    else if ( arg === '--config' ) {
      const next = argv[ ++i ];
      if ( !next ) fail( '--config 后面要跟配置文件路径' );
      given.push( next );
    } else if ( arg.startsWith( '--config=' ) ) {
      given.push( arg.slice( '--config='.length ) );
    } else if ( arg.startsWith( '-' ) ) {
      // 打错参数名如果静默走默认路径，可能连上本不该连的环境
      fail( `不认识的参数 ${arg}，只接受 init、--config <文件路径>、--version/-v、--help/-h` );
    } else if ( SQL_PREFIX.test( arg ) ) {
      if ( result.sql ) fail( '一次只能直连执行一条 SQL' );
      result.sql = arg;
    } else given.push( arg );
  }
  if ( given.length > 1 ) fail( `只能指定一个配置文件，给了 ${given.length} 个：${given.join( ' ' )}` );
  if ( result.init && result.sql ) fail( 'init 只生成配置文件模板，不接受 SQL' );
  result.configPath = given[ 0 ] || '';
  return result;
}

function resolveConfigPath( cwd, explicit ) {
  if ( !explicit ) return path.join( cwd, CONFIG_PATH );
  const expanded = explicit.startsWith( '~/' ) ? path.join( os.homedir(), explicit.slice( 2 ) ) : explicit;
  return path.resolve( cwd, expanded );
}

// init 命令：在默认位置（--config / 裸路径可指定别的位置）生成模板配置文件；已存在则拒绝覆盖
function initConfig( cwd = process.cwd(), explicit = '' ) {
  const filePath = resolveConfigPath( cwd, explicit );
  if ( fs.existsSync( filePath ) ) {
    fail( `配置文件已存在，不覆盖：${filePath}。要重新生成请先删掉旧文件。` );
  }
  try {
    fs.mkdirSync( path.dirname( filePath ), { recursive: true } );
    fs.writeFileSync( filePath, `${JSON.stringify( TEMPLATE, null, 2 )}\n` );
  } catch ( err ) {
    fail( `写入模板配置失败：${filePath} —— ${err.message}` );
  }
  return filePath;
}

function loadConfig( cwd = process.cwd(), explicit = '' ) {
  const filePath = resolveConfigPath( cwd, explicit );
  if ( !fs.existsSync( filePath ) ) {
    const fallback = path.join( cwd, CONFIG_PATH );
    fail( `未找到配置文件 ${filePath}${explicit && filePath !== fallback ? `（默认位置是 ${fallback}）` : ''}。`
      + `本工具不接受环境变量、也不内置任何环境地址，请显式给出文件。` );
  }

  let parsed;
  try {
    parsed = JSON.parse( fs.readFileSync( filePath, 'utf8' ) );
  } catch ( err ) {
    fail( `配置文件解析失败：${filePath} —— ${err.message}` );
  }
  if ( !parsed || typeof parsed !== 'object' || Array.isArray( parsed ) ) {
    fail( `配置文件顶层必须是对象：${filePath}` );
  }

  const warnings = [];
  for ( const key of Object.keys( parsed ) ) {
    if ( key in KEYS ) continue;
    const near = Object.keys( KEYS ).find( v => v.toLowerCase() === key.toLowerCase() );
    warnings.push( near
      ? `${filePath} 里的 "${key}" 不是已知配置项，已忽略——是否想写 "${near}"？`
      : `${filePath} 里的 "${key}" 不是已知配置项，已忽略` );
  }

  if ( !parsed.servant ) {
    fail( `${filePath} 缺少 "servant"：请填写完整 servant 值。` );
  }
  if ( typeof parsed.servant !== 'string' || !parsed.servant.includes( '@' ) ) {
    fail( `${filePath} 的 servant 缺少 \`<应用名>.TgDataAsyncServer.TgDataAsyncObj@\` 前缀，只给 endpoint 是不够的。` );
  }

  // 键存在就按它校验，写 null 也算错——不做静默兜底
  const raw = ( key, def ) => ( key in parsed ? parsed[ key ] : def );

  return {
    config: {
      servant: parsed.servant.trim(),
      allowWrite: truthy( parsed.allowWrite ),
      maxRows: positiveInt( 'maxRows', raw( 'maxRows', 200 ), filePath ),
      timeoutMs: positiveInt( 'timeoutMs', raw( 'timeoutMs', 30000 ), filePath ),
      version: version( 'version', raw( 'version', 2 ), filePath ),
    },
    warnings,
    filePath,
  };
}

module.exports = { loadConfig, initConfig, parseArgs, CONFIG_PATH };
