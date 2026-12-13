<?php

namespace Plugin\YenrailJpyc\Controller\Admin;

use Eccube\Controller\AbstractController;
use Plugin\YenrailJpyc\Service\Config;
use Symfony\Component\Routing\Annotation\Route;

class ConfigController extends AbstractController
{
    public function __construct(private Config $config)
    {
    }

    /**
     * What is set (never the values of the key and the secret), and the webhook address to give the checkout server.
     *
     * @Route("/%eccube_admin_route%/yenrail_jpyc/config", name="yenrail_jpyc_admin_config")
     */
    public function index()
    {
        $names = ['YENRAIL_ENDPOINT', 'YENRAIL_API_ENDPOINT', 'YENRAIL_API_KEY', 'YENRAIL_HOOK_SECRET', 'YENRAIL_WALLET_URL'];
        $rows = [];
        foreach ($names as $n) {
            $v = $this->config->get($n);
            $rows[] = ['name' => $n, 'set' => $v !== '', 'shown' => in_array($n, ['YENRAIL_API_KEY', 'YENRAIL_HOOK_SECRET'], true) ? '' : $v];
        }

        return $this->render('YenrailJpyc/Resource/template/admin/config.twig', [
            'rows' => $rows,
            'webhook' => $this->generateUrl('yenrail_jpyc_webhook', [], 0),
            'ready' => $this->config->ready(),
        ]);
    }
}
