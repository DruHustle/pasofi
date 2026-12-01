import copy,hashlib,importlib.util,pathlib,tempfile,unittest
spec=importlib.util.spec_from_file_location('ensure',pathlib.Path(__file__).with_name('onesa-radius-ensure.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
pins={name: {'image': 'sha256:'+ch*64, 'source_dir': '/qualified/'+ch, 'sha256': {}} for name,ch in ((m.RADIUS,'a'),(m.AUTHORITY,'b'))}
def fixture(name):
    return {'Name':'/'+name,'Image':pins[name]['image'],
      'HostConfig':{'RestartPolicy':{'Name':'unless-stopped'},'NetworkMode':'bridge','PortBindings':copy.deepcopy(m.PORTS) if name==m.RADIUS else {}},
      'NetworkSettings':{'Networks':{n:{} for n in m.NETWORKS[name]}},
      'Mounts':[{'Destination':k,'Source':str(v),'RW':False} for k,v in m.expected_mounts(name, pins).items()],
      'Config':{'Env':['PASOFI_RADIUS_QUALIFIED=true']+(['PASOFI_RADIUS_TUNNEL_IP=10.77.254.1'] if name==m.RADIUS else [])}}
class TestEnsure(unittest.TestCase):
    def test_readonly_code_pins_are_independent_for_each_service(self):
        with tempfile.TemporaryDirectory() as temp:
            config = copy.deepcopy(pins)
            for name in config:
                directory = pathlib.Path(temp) / name
                directory.mkdir()
                config[name]['source_dir'] = str(directory)
                for leaf in m.CODE_BINDS[name].values():
                    (directory / leaf).write_bytes(leaf.encode())
                    config[name]['sha256'][leaf] = hashlib.sha256(leaf.encode()).hexdigest()
            self.assertEqual(m.validate_pins(config), config)
            (directory / leaf).write_bytes(b'different')
            with self.assertRaises(ValueError):
                m.validate_pins(config)
    def test_reviewed_definitions_pass(self):
        for name in (m.RADIUS,m.AUTHORITY):m.validate_definition(name,fixture(name),pins)
    def test_unexpected_exposure_identity_and_network_fail(self):
        for change in ('wildcard','extra_port','wrong_image','host_network','extra_network','unqualified','duplicate_gate','writable_mount','wrong_mount'):
            x=fixture(m.RADIUS)
            if change=='wildcard':x['HostConfig']['PortBindings']['1812/udp'][0]['HostIp']='0.0.0.0'
            if change=='extra_port':x['HostConfig']['PortBindings']['22/tcp']=[{'HostIp':'0.0.0.0','HostPort':'22'}]
            if change=='wrong_image':x['Image']='sha256:other'
            if change=='host_network':x['HostConfig']['NetworkMode']='host'
            if change=='extra_network':x['NetworkSettings']['Networks']['unreviewed']={}
            if change=='unqualified':x['Config']['Env']=[]
            if change=='duplicate_gate':x['Config']['Env'].append('PASOFI_RADIUS_QUALIFIED=false')
            if change=='writable_mount':x['Mounts'][0]['RW']=True
            if change=='wrong_mount':x['Mounts'][0]['Source']='/unexpected'
            with self.subTest(change=change),self.assertRaises(ValueError):m.validate_definition(m.RADIUS,x,pins)
    def test_authority_must_not_publish_ports(self):
        x=fixture(m.AUTHORITY);x['HostConfig']['PortBindings']={'3443/tcp':[{'HostIp':'0.0.0.0','HostPort':'3443'}]}
        with self.assertRaises(ValueError):m.validate_definition(m.AUTHORITY,x,pins)
if __name__=='__main__':unittest.main()
