import type {Pool,PoolClient} from 'pg';

/**
 * One consistent read for the pages that keep asking. Aborting a browser fetch does not
 * cancel a PostgreSQL statement, so the server ends it after two seconds. The local limit
 * is reset on commit/rollback.
 */
export async function boundedRead<T>(pool:Pool,read:(client:PoolClient)=>Promise<T>):Promise<T>{
 const client=await pool.connect();let discard=false;
 try{
  await client.query('BEGIN READ ONLY');
  await client.query("SET LOCAL statement_timeout='2s'");
  const result=await read(client);
  await client.query('COMMIT');return result;
 }catch(error){try{await client.query('ROLLBACK');}catch{discard=true;}throw error;}
 finally{client.release(discard);}
}
