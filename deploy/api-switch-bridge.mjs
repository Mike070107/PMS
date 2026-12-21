import net from 'node:net';
import {pathToFileURL} from 'node:url';

// 只在隔离演练中启用。仅重试尚未向 API 发送任何字节的 TCP 建连。
export function createBridge({port=4000, waitMs=5000, maxPending=64, retryMs=100}={}) {
  let pending=0;
  return net.createServer({pauseOnConnect:true}, client => {
    client.on('error', () => client.destroy());
    if (pending >= maxPending) return client.destroy();
    pending++;
    let upstream, timer, connected=false, done=false;
    const finish = () => {
      if (done) return;
      done=true;
      if (!connected) pending--;
      clearTimeout(timer);
      clearTimeout(deadline);
      upstream?.destroy();
      client.destroy();
    };
    const deadline=setTimeout(finish,waitMs);
    client.once('close',finish);
    const connect = () => {
      if (done) return;
      const socket=net.createConnection({host:'127.0.0.1',port});
      upstream=socket;
      socket.once('error',err => {
        if (done) return;
        if (connected || err.code !== 'ECONNREFUSED') return finish();
        timer=setTimeout(connect,retryMs);
      });
      socket.once('connect',() => {
        if (done) return socket.destroy();
        connected=true;
        pending--;
        clearTimeout(deadline);
        socket.once('close',() => { if (!socket.readableEnded) finish(); });
        client.pipe(socket);
        socket.pipe(client);
      });
    };
    connect();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server=createBridge();
  server.listen(14000,'127.0.0.1');
  const drain=()=>server.close();
  process.once('SIGTERM',drain);
  process.once('SIGINT',drain);
}
