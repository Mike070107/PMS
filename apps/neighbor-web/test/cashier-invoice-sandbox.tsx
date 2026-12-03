import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import Cashier from '@/pages/Cashier';
import {IconSprite} from '@/components/Icon';
import {auth} from '@/lib/auth';
import {configure} from '@pms/api-client';
import '@/styles/design.css';
import '@/styles/app.css';
import '@/styles/erp-reference.css';

const token='test.'+btoa(JSON.stringify({exp:Math.floor(Date.now()/1000)+7200}))+'.local';
auth.setLogin({accessToken:token,user:{id:1,tenantId:1,name:'联调收银员'}} as any);
auth.setAccess({scopeAll:false,communityIds:[1],pages:{fees:{view:true,edit:true},business:{view:true,edit:true}}} as any,auth.captureIdentity());
configure({baseURL:'/api/v1',getToken:()=>undefined});
createRoot(document.getElementById('root')!).render(<MemoryRouter initialEntries={['/cashier?parkingRequest=1']}>
  <IconSprite/><p style={{padding:'8px 16px'}}>本机收银联调 · 虚拟收款和发票 · 打印输出至驱动测试文件</p><Cashier/>
</MemoryRouter>);
