import copy,importlib.util,pathlib,unittest
spec=importlib.util.spec_from_file_location('site02_ensure',pathlib.Path(__file__).with_name('site02-ensure.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def fixture(name):
    return {'Name':'/'+name,'Image':m.EXPECTED[name],
      'HostConfig':{'RestartPolicy':{'Name':'unless-stopped'},'NetworkMode':'bridge','PortBindings':copy.deepcopy(m.PORTS) if name==m.RADIUS else {}},
      'NetworkSettings':{'Networks':{n:{} for n in m.NETWORKS[name]}},
      'Mounts':[{'Destination':k,'Source':str(v),'RW':False} for k,v in m.MOUNTS[name].items()],
      'Config':{'Labels':{'com.docker.compose.project':m.PROJECT},'Env':['PAMOFI_RADIUS_QUALIFIED=true']+(['PAMOFI_RADIUS_TUNNEL_IP=10.77.254.4'] if name==m.RADIUS else [])}}
def ss(endpoints):
    return '\n'.join(f'UNCONN 0 0 {endpoint} 0.0.0.0:*' for endpoint in endpoints)
class TestSite02Ensure(unittest.TestCase):
    def test_reviewed_definitions_pass(self):
        for name in (m.RADIUS,m.AUTHORITY):m.validate_definition(name,fixture(name))
    def test_binds_only_the_site02_tunnel_address(self):
        self.assertEqual(m.PORTS,{'1812/udp':[{'HostIp':'10.77.254.4','HostPort':'1812'}],'1813/udp':[{'HostIp':'10.77.254.4','HostPort':'1813'}]})
        self.assertNotEqual(m.SITE02_BIND,m.SITE01_BIND)
    def test_unexpected_exposure_identity_and_network_fail(self):
        for change in ('wildcard','site01_bind','extra_port','wrong_image','wrong_project','host_network','extra_network','unqualified','duplicate_gate','site01_tunnel','writable_mount','wrong_mount','site01_material'):
            x=fixture(m.RADIUS)
            if change=='wildcard':x['HostConfig']['PortBindings']['1812/udp'][0]['HostIp']='0.0.0.0'
            if change=='site01_bind':x['HostConfig']['PortBindings']['1813/udp'][0]['HostIp']='10.77.254.1'
            if change=='extra_port':x['HostConfig']['PortBindings']['22/tcp']=[{'HostIp':'0.0.0.0','HostPort':'22'}]
            if change=='wrong_image':x['Image']='sha256:other'
            if change=='wrong_project':x['Config']['Labels']['com.docker.compose.project']='pamofi-production'
            if change=='host_network':x['HostConfig']['NetworkMode']='host'
            if change=='extra_network':x['NetworkSettings']['Networks']['pamofi-production_radius_ingress']={}
            if change=='unqualified':x['Config']['Env']=[]
            if change=='duplicate_gate':x['Config']['Env'].append('PAMOFI_RADIUS_QUALIFIED=false')
            if change=='site01_tunnel':x['Config']['Env'][1]='PAMOFI_RADIUS_TUNNEL_IP=10.77.254.1'
            if change=='writable_mount':x['Mounts'][0]['RW']=True
            if change=='wrong_mount':x['Mounts'][0]['Source']='/unexpected'
            if change=='site01_material':x['Mounts'][3]['Source']='/home/ubuntu/pamofi/production/radius-preparation-20261103/site01/clients.conf'
            with self.subTest(change=change),self.assertRaises(ValueError):m.validate_definition(m.RADIUS,x)
    def test_authority_must_not_publish_ports(self):
        x=fixture(m.AUTHORITY);x['HostConfig']['PortBindings']={'3443/tcp':[{'HostIp':'0.0.0.0','HostPort':'3443'}]}
        with self.assertRaises(ValueError):m.validate_definition(m.AUTHORITY,x)
    def test_listeners(self):
        site01=['10.77.254.1:1812','10.77.254.1:1813'];site02=['10.77.254.4:1812','10.77.254.4:1813']
        m.validate_listeners(ss(site02))
        m.validate_listeners(ss(site01+site02))
        for endpoints in ([],site01,site02[:1]+site01,site02+site02[:1],site02+['0.0.0.0:1812'],site02+['[::]:1813'],site02+['10.0.0.9:1812']):
            with self.subTest(endpoints=endpoints),self.assertRaises(ValueError):m.validate_listeners(ss(endpoints))
if __name__=='__main__':unittest.main()
