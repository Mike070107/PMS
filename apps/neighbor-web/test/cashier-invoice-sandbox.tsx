import {createRoot} from 'react-dom/client';
import {BrowserRouter,MemoryRouter,Route,Routes,Navigate} from 'react-router-dom';
import Staff from '@/pages/Staff';
import Shell from '@/components/Shell';
import UiPreferencesProvider from '@/components/UiPreferencesProvider';
import InvoiceAccount from '@/pages/InvoiceAccount';
import Cashier from '@/pages/Cashier';
import {IconSprite} from '@/components/Icon';
import {auth} from '@/lib/auth';
import {configure} from '@pms/api-client';
import '@/styles/design.css';
import '@/styles/app.css';
import '@/styles/large.css';
import '@/styles/guards.css';
import '@/styles/calendar.css';
import '@/styles/erp-reference.css';

const token='test.'+btoa(JSON.stringify({exp:Math.floor(Date.now()/1000)+7200}))+'.local';
auth.setLogin({accessToken:token,user:{id:1,tenantId:1,name:'联调收银员'}} as any);
const grant=new URLSearchParams(location.search).get('grant');
auth.setAccess({scopeAll:false,communityIds:[1],pages:{roles:{view:true,edit:true},fees:{view:true,edit:true},business:{view:true,edit:true},...(grant==='settings'?{settings:{view:true,edit:true}}:{'invoice-account':{view:true,edit:grant!=='view'}})}} as any,auth.captureIdentity());
configure({baseURL:'/api/v1',getToken:()=>undefined});
createRoot(document.getElementById('root')!).render((location.port==='18760'||['/invoice-account','/staff'].includes(location.pathname)||new URLSearchParams(location.search).has('account'))?<UiPreferencesProvider><BrowserRouter><IconSprite/><Routes><Route element={<Shell/>}><Route path="/staff" element={<Staff/>}/><Route path="/" element={<Navigate to="/cashier" replace/>}/><Route path="/cashier" element={<p>隔离收银台</p>}/><Route path="/invoice-account" element={<InvoiceAccount/>}/></Route></Routes></BrowserRouter></UiPreferencesProvider>:<MemoryRouter initialEntries={['/cashier?parkingRequest=1']}>
  <IconSprite/><p style={{padding:'8px 16px'}}>本机收银联调 · 虚拟收款和发票 · 打印输出至驱动测试文件</p><Cashier/>
</MemoryRouter>);
