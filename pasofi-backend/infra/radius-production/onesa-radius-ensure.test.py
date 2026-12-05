import copy,importlib.util,pathlib,unittest
spec=importlib.util.spec_from_file_location('ensure',pathlib.Path(__file__).with_name('onesa-radius-ensure.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
def fixture(name):
    return {'Name':'/'+name,'Image':m.EXPECTED[name],
      'HostConfig':{'RestartPolicy':{'Name':'unless-stopped'},'NetworkMode':'bridge','PortBindings':copy.deepcopy(m.PORTS) if name==m.RADIUS else {}},
      'NetworkSettings':{'Networks':{n:{} for n in m.NETWORKS[name]}},
      'Mounts':[{'Destination':k,'Source':str(v),'RW':False} for k,v in m.MOUNTS[name].items()],
      'Config':{'Env':['PAMOFI_RADIUS_QUALIFIED=true']+(['PAMOFI_RADIUS_TUNNEL_IP=10.77.254.1'] if name==m.RADIUS else [])}}
class TestEnsure(unittest.TestCase):
    def test_reviewed_definitions_pass(self):
        for name in (m.RADIUS,m.AUTHORITY):m.validate_definition(name,fixture(name))
    def test_unexpected_exposure_identity_and_network_fail(self):
        for change in ('wildcard','extra_port','wrong_image','host_network','extra_network','unqualified','duplicate_gate','writable_mount','wrong_mount'):
            x=fixture(m.RADIUS)
            if change=='wildcard':x['HostConfig']['PortBindings']['1812/udp'][0]['HostIp']='0.0.0.0'
            if change=='extra_port':x['HostConfig']['PortBindings']['22/tcp']=[{'HostIp':'0.0.0.0','HostPort':'22'}]
            if change=='wrong_image':x['Image']='sha256:other'
            if change=='host_network':x['HostConfig']['NetworkMode']='host'
            if change=='extra_network':x['NetworkSettings']['Networks']['unreviewed']={}
            if change=='unqualified':x['Config']['Env']=[]
            if change=='duplicate_gate':x['Config']['Env'].append('PAMOFI_RADIUS_QUALIFIED=false')
            if change=='writable_mount':x['Mounts'][0]['RW']=True
            if change=='wrong_mount':x['Mounts'][0]['Source']='/unexpected'
            with self.subTest(change=change),self.assertRaises(ValueError):m.validate_definition(m.RADIUS,x)
    def test_authority_must_not_publish_ports(self):
        x=fixture(m.AUTHORITY);x['HostConfig']['PortBindings']={'3443/tcp':[{'HostIp':'0.0.0.0','HostPort':'3443'}]}
        with self.assertRaises(ValueError):m.validate_definition(m.AUTHORITY,x)

    def test_primary_listeners_remain_required_when_second_site_is_staged(self):
        primary=['10.77.254.1:1812','10.77.254.1:1813']
        secondary=['10.245.16.10:1812','10.245.16.10:1813']

        def ss(endpoints):
            return '\n'.join(f'UNCONN 0 0 {endpoint} 0.0.0.0:*' for endpoint in endpoints)

        m.validate_listeners(ss(primary))
        m.validate_listeners(ss(primary),'10.245.16.10')
        m.validate_listeners(ss(secondary+primary),'10.245.16.10')
        for endpoints,bind in [
            (primary+secondary,''),
            (primary+secondary,'10.245.16.11'),
            (primary+secondary[:1],'10.245.16.10'),
            (primary+secondary+['0.0.0.0:1812'],'10.245.16.10'),
            (primary+['[::]:1813'],'10.245.16.10'),
            (primary+primary,'10.245.16.10'),
            (secondary,'10.245.16.10'),
            (primary,'10.77.254.1'),
            (primary,'8.8.8.8'),
            (primary,'172.32.0.1'),
        ]:
            with self.subTest(endpoints=endpoints,bind=bind),self.assertRaises(ValueError):
                m.validate_listeners(ss(endpoints),bind)
if __name__=='__main__':unittest.main()
