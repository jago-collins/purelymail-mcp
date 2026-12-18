"""Black-box checks. Never provide a reader key or IMAP password."""
import subprocess, urllib.parse, secrets, json, re, hashlib, base64
from inbox import reader_host

origin='https://'+reader_host()

def get(path, body=None):
    cmd=['curl','--disable','--max-time','22','-sS','-i','-w','\n%{http_code}']
    if body is not None: cmd+=['-H','Content-Type: application/json','--data-binary',json.dumps(body)]
    r=subprocess.run(cmd+[origin+path],capture_output=True,text=True)
    if r.returncode: raise RuntimeError(r.stderr[:90])
    out,status=r.stdout.rsplit('\n',1)
    header,_,page=out.rpartition('\n\n')
    print(path.split('?')[0],status,flush=True)
    return int(status),header.lower(),page
def check():
    status,h,b=get('/')
    assert status==200 and 'reader key' in b.lower() and 'fictional demo' not in b.lower()
    status,h,b=get('/mcp',{'jsonrpc':'2.0','method':'initialize','id':1,'params':{}})
    assert status==401 and 'oauth-protected-resource/mcp' in h, (h.split('www-authenticate:')[-1][:85],b[:90])
    for suffix in ['/mcp','']:
        status,h,b=get('/.well-known/oauth-protected-resource'+suffix)
        assert status==200
        data=json.loads(b)
        assert data['resource']==origin+'/mcp' and data['scopes_supported']==['mail:read']
        assert data['authorization_servers']==[origin]
    status,h,b=get('/.well-known/oauth-authorization-server')
    assert status==200
    data=json.loads(b)
    assert data['issuer']==origin and data['client_id_metadata_document_supported']==True
    assert data['authorization_response_iss_parameter_supported']==True
    assert data['code_challenge_methods_supported']==['S256']
    assert data['authorization_endpoint']==origin+'/authorize'
    verifier=secrets.token_urlsafe(32)
    params=dict(client_id='https://chatgpt.com/oauth/client.json',redirect_uri='https://chatgpt.com/connector_platform_oauth_redirect',response_type='code',code_challenge_method='S256',resource=origin+'/mcp',scope='mail:read offline_access',state=secrets.token_urlsafe(36),code_challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('='))
    status,h,b=get('/authorize?'+urllib.parse.urlencode(params))
    if status!=200: print(re.sub(r'[^ A-Za-z.]','',b[:125]))
    assert status==200 and 'Allow read access' in b and 'type="password"' in b and 'no-store' in h and 'set-cookie:' in h
    print('OK - mailbox untouched, stopped before consent.')
if __name__=='__main__':check()
